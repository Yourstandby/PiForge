#!/usr/bin/env node
/**
 * 桌面壳热更新：Electron 只当"浏览器"，连一条**已经在跑**的 next dev。
 *
 * 为什么不再让 Electron 自己起 next dev：next dev 用 .next/dev/lock 做单实例互斥
 * （锁里写着 pid/port）。旧做法（PIFORGE_USE_NEXT=1）会让 Electron 在窗口进程里再
 * spawn 一个 next dev，于是：
 *   - 已有 dev server 时，第二个进程抢锁立刻退出 → Electron 按退避策略反复重启
 *     → 窗口永远停在"正在启动本地服务"，而命令行里子进程确实在跑；
 *   - 连端口都可能被 choosePort 换走，UI 请求打到一个没人监听的地址。
 *
 * 所以改成：**一条 dev server，多个客户端**。
 *   1. 30141 已经有 next dev 在跑 → 直接复用（不碰它的 .next 锁）；
 *   2. 没有 → 这里起一个 npm run dev（前台输出，退出时连带杀掉）；
 *   3. 用 PIFORGE_DEV_URL 告诉 Electron 连它，渲染层照常 HMR。
 *
 * 另外剥掉从 PiForge 内置终端继承来的 PIFORGE_AGENT_ENDPOINT / PIFORGE_AGENT_TOKEN：
 * 那是**正在运行的桌面 App** 的命名管道，子进程抢同一个 pipe 必然 EADDRINUSE。
 * 确实要复用就设 PIFORGE_DEV_KEEP_HOST_ENV=1。
 *
 * 用法：
 *   npm run dev:electron:hot              # 复用或自起 dev server，再拉起 Electron
 *   npm run dev:electron:hot -- --dry-run # 只打印判断，不构建、不启动
 *   npm run dev:electron:hot -- --reuse-only  # 没有现成 dev server 就报错退出
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { nodeChildEnv } from "./lib/node-env.mjs";
import { scrubInheritedHostEnvInPlace } from "./lib/host-env-scrub.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run") || process.env.PIFORGE_DEV_HOT_DRY_RUN === "1";
const reuseOnly = args.includes("--reuse-only");
const portArgIndex = args.findIndex((arg) => arg === "--port");
const port =
  (portArgIndex >= 0 ? args[portArgIndex + 1] : undefined) ?? process.env.PORT?.trim() ?? "30141";
const devOrigin = `http://127.0.0.1:${port}`;
const READY_TIMEOUT_MS = Number(process.env.PIFORGE_DEV_READY_TIMEOUT_MS ?? 240_000);

const electronDistMain = path.join(repoRoot, "electron", "dist", "main.js");
const electronSrcDir = path.join(repoRoot, "electron");

// ---------------------------------------------------------------------------
// 环境变量：清掉从 PiForge 内置终端继承来的宿主变量
// ---------------------------------------------------------------------------
// 最要紧的是 ELECTRON_RUN_AS_NODE=1：不清掉的话新 Electron 会退化成纯 Node，
// require("electron") 回落到 npm 包 → "Electron failed to install correctly"，
// 而命令行里看着子进程活得好好的（"子程序在跑，加载不了"）。
const scrubbedKeys = scrubInheritedHostEnvInPlace();
if (scrubbedKeys.length > 0 && !dryRun) {
  console.log(`[dev:electron:hot] 已剥掉继承的宿主变量：${scrubbedKeys.join(", ")}`);
}

function childEnv(extra = {}) {
  return { ...nodeChildEnv(process.env), ...extra };
}

// ---------------------------------------------------------------------------
// dev server：探测 / 复用 / 自起
// ---------------------------------------------------------------------------
async function isDevServerUp(origin) {
  try {
    const response = await fetch(origin, { signal: AbortSignal.timeout(2_000) });
    // 任何 HTTP 响应都算"有人监听"；401/500 也说明服务在，只是页面有问题。
    return response.status < 500;
  } catch {
    return false;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForDevServer(origin, child) {
  const startedAt = Date.now();
  let lastNotice = 0;
  while (Date.now() - startedAt < READY_TIMEOUT_MS) {
    if (child && child.exitCode !== null) {
      throw new Error(`npm run dev 已退出（exit ${child.exitCode}），dev server 起不来`);
    }
    if (await isDevServerUp(origin)) return true;
    const elapsed = Date.now() - startedAt;
    if (elapsed - lastNotice > 5_000) {
      lastNotice = elapsed;
      console.log(`[dev:electron:hot] 等 dev server 就绪… ${Math.round(elapsed / 1000)}s`);
    }
    await sleep(500);
  }
  return false;
}

/** Windows 上 npm 是 npm.cmd，且它会包一层 cmd.exe：杀进程必须整棵树。 */
function killTree(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === "win32" && child.pid) {
    spawnSync("taskkill.exe", ["/PID", String(child.pid), "/F", "/T"], { windowsHide: true });
    return;
  }
  try {
    child.kill("SIGTERM");
  } catch {
    // 已经走了
  }
}

// ---------------------------------------------------------------------------
// Electron 主进程产物新鲜度
// ---------------------------------------------------------------------------
function collectSources(dir, acc = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const entry of entries) {
    if (entry.name === "dist" || entry.name === "node_modules" || entry.name.startsWith("dist-")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectSources(full, acc);
      continue;
    }
    if (!/\.(ts|mts|json|html)$/.test(entry.name)) continue;
    if (entry.name.endsWith(".test.ts")) continue;
    acc.push(full);
  }
  return acc;
}

function newestSourceMtime() {
  let newest = 0;
  for (const file of collectSources(electronSrcDir)) {
    try {
      newest = Math.max(newest, statSync(file).mtimeMs);
    } catch {
      // 刚被改名的文件，忽略
    }
  }
  return newest;
}

function distMainMtime() {
  try {
    return statSync(electronDistMain).mtimeMs;
  } catch {
    return 0;
  }
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------
const devServerUp = await isDevServerUp(devOrigin);
const distMtime = distMainMtime();
const sourceMtime = newestSourceMtime();
const needsBuild = distMtime === 0 || sourceMtime > distMtime || process.env.PIFORGE_DEV_REBUILD_ELECTRON === "1";

if (dryRun) {
  console.log(
    [
      `[dev:electron:hot] dry-run`,
      `  dev server : ${devOrigin} → ${devServerUp ? "已在跑，复用" : reuseOnly ? "没在跑（--reuse-only 会失败）" : "没在跑，本脚本会起 npm run dev"}`,
      `  electron   : dist=${new Date(distMtime).toISOString()} source=${new Date(sourceMtime).toISOString()} → ${needsBuild ? "会先 npm run build:electron" : "跳过构建"}`,
      `  host env   : ${process.env.PIFORGE_DEV_KEEP_HOST_ENV === "1" ? "保留继承（PIFORGE_DEV_KEEP_HOST_ENV=1）" : "剥掉继承的 ELECTRON_RUN_AS_NODE / PIFORGE_AGENT_* / PIFORGE_USE_NEXT 等"}`,
    ].join("\n"),
  );
  process.exit(0);
}

if (devServerUp) {
  console.log(`[dev:electron:hot] 复用已在跑的 dev server：${devOrigin}（HMR 直接生效）`);
} else if (reuseOnly) {
  console.error(
    [
      `[dev:electron:hot] ${devOrigin} 上没有 dev server。`,
      "先另开一个终端跑 npm run dev，或去掉 --reuse-only 让本脚本代起。",
    ].join("\n"),
  );
  process.exit(1);
}

if (needsBuild) {
  console.log("[dev:electron:hot] electron/ 源码比产物新（或产物缺失），先构建主进程…");
  const build = spawnSync("npm", ["run", "build:electron"], {
    cwd: repoRoot,
    stdio: "inherit",
    shell: process.platform === "win32",
    env: childEnv(),
  });
  if (build.status !== 0) {
    console.error(`[dev:electron:hot] 构建失败（exit ${build.status ?? 1}）`);
    process.exit(build.status ?? 1);
  }
} else {
  console.log("[dev:electron:hot] 主进程产物是最新的，跳过构建（PIFORGE_DEV_REBUILD_ELECTRON=1 强制重建）");
}

let devChild = null;
let electronChild = null;
let shuttingDown = false;

function shutdown(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  killTree(devChild);
  killTree(electronChild);
  setTimeout(() => process.exit(code), 300);
}

process.on("SIGINT", () => shutdown(130));
process.on("SIGTERM", () => shutdown(143));

if (!devServerUp) {
  console.log(`[dev:electron:hot] 起 dev server：npm run dev（端口 ${port}）`);
  devChild = spawn("npm", ["run", "dev"], {
    cwd: repoRoot,
    stdio: "inherit",
    shell: process.platform === "win32",
    env: childEnv({ PORT: port }),
  });
  devChild.on("exit", (code) => {
    if (!shuttingDown) {
      console.log(`[dev:electron:hot] npm run dev 退出（code=${code}），一并退出`);
      shutdown(code ?? 0);
    }
  });
}

const ready = await waitForDevServer(devOrigin, devChild);
if (!ready) {
  console.error(
    [
      `[dev:electron:hot] ${Math.round(READY_TIMEOUT_MS / 1000)}s 内 ${devOrigin} 没有就绪`,
      "排查：上面 npm run dev 的输出；或 PIFORGE_DEV_READY_TIMEOUT_MS 调大等待时间。",
    ].join("\n"),
  );
  shutdown(1);
  process.exit(1);
}
console.log(`[dev:electron:hot] dev server 就绪：${devOrigin} → 启动 Electron`);

electronChild = spawn(process.execPath, [path.join(repoRoot, "scripts", "run-electron.mjs")], {
  cwd: repoRoot,
  stdio: "inherit",
  env: childEnv({
    PIFORGE_DEV_URL: devOrigin,
    // 静态导出的新鲜度检查在这条路径上没有意义（窗口不读 out/）。
    PIFORGE_SKIP_STATIC_FRESHNESS: "1",
  }),
});

electronChild.on("error", (error) => {
  console.error("[dev:electron:hot] 无法启动 Electron", error);
  shutdown(1);
});

electronChild.on("exit", (code, signal) => {
  if (shuttingDown) return;
  console.log(`[dev:electron:hot] Electron 退出（code=${code ?? "null"}, signal=${signal ?? "none"}）`);
  shutdown(code ?? 0);
});
