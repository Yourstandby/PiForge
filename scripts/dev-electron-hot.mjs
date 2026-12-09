#!/usr/bin/env node
/**
 * 桌面壳的热更新开发流。
 *
 * 为什么需要单独一个脚本：默认（P1-4 之后）Electron 走「静态直出」——
 * `piforge://` 协议直读仓库根的 `out/`（见 electron/main.ts 的 installStaticProtocol），
 * 所以改一行 CSS 也要 `npm run build:static` 再刷新，桌面窗口里没有任何 HMR。
 *
 * 但 `PIFORGE_USE_NEXT=1` 保留了 0.9.0 的 HTTP 回退路径：dev 未打包时 Electron 自己
 * spawn `next dev`（electron/main.ts 的 startNextServer），窗口加载
 * `http://127.0.0.1:30141`，Next 的 HMR websocket 直接生效 —— 渲染层的改动
 * （app/ components/ lib/ 里的前端代码）保存就热替换，不用重建静态导出。
 *
 * 这个脚本只做两件事：
 *   1. 需要时先 `npm run build:electron`（tsc electron + agent-host + startup.html）；
 *   2. 带上 `PIFORGE_USE_NEXT=1` 启动 Electron。
 *
 * 主进程代码（electron/*.ts）改完仍然要重跑本脚本：main 进程没有 HMR。
 * 静态导出的新鲜度检查（check:dev-static）在这条路径上无意义，直接跳过。
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { nodeChildEnv } from "./lib/node-env.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const electronDistMain = path.join(repoRoot, "electron", "dist", "main.js");
const electronSrcDir = path.join(repoRoot, "electron");

/** 收集 electron/ 下参与编译的源文件（排除产物目录与测试）。 */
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
      // 文件刚被删/换名，忽略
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

/** 只打印判断结果、不构建也不启动：用来核对"会不会白跑一次 build"。 */
const dryRun = process.argv.includes("--dry-run") || process.env.PIFORGE_DEV_HOT_DRY_RUN === "1";
const distMtime = distMainMtime();
const sourceMtime = newestSourceMtime();
const stale = distMtime === 0 || sourceMtime > distMtime;
const forced = process.env.PIFORGE_DEV_REBUILD_ELECTRON === "1";

if (!existsSync(electronDistMain)) {
  console.log("[dev:electron:hot] electron/dist/main.js 不存在，先构建主进程");
} else if (stale) {
  console.log("[dev:electron:hot] electron/ 源码比产物新，先构建主进程");
}

if (dryRun) {
  console.log(
    `[dev:electron:hot] dry-run：dist=${new Date(distMtime).toISOString()} source=${new Date(sourceMtime).toISOString()} → ${stale || forced ? "会先 npm run build:electron" : "跳过构建"}`,
  );
  console.log("[dev:electron:hot] dry-run：不会构建、不会启动 Electron");
  process.exit(0);
}

if (stale || forced) {
  const result = spawnSync("npm", ["run", "build:electron"], {
    cwd: repoRoot,
    stdio: "inherit",
    shell: true,
    env: nodeChildEnv(process.env),
  });
  if (result.status !== 0) {
    console.error(`[dev:electron:hot] 构建失败（exit ${result.status ?? 1}）`);
    process.exit(result.status ?? 1);
  }
} else {
  console.log("[dev:electron:hot] 主进程产物是最新的，跳过构建（PIFORGE_DEV_REBUILD_ELECTRON=1 强制重建）");
}

console.log("[dev:electron:hot] 以 PIFORGE_USE_NEXT=1 启动 Electron：渲染层走 next dev，改动即热更新");

const child = spawn(process.execPath, [path.join(repoRoot, "scripts", "run-electron.mjs")], {
  cwd: repoRoot,
  stdio: "inherit",
  env: {
    ...nodeChildEnv(process.env),
    PIFORGE_USE_NEXT: "1",
    // 静态导出的新鲜度检查在这条路径上没有意义（窗口不读 out/）。
    PIFORGE_SKIP_STATIC_FRESHNESS: "1",
  },
});

function forward(signal) {
  try {
    child.kill(signal);
  } catch {
    // 已经退出
  }
}

process.on("SIGINT", () => forward("SIGINT"));
process.on("SIGTERM", () => forward("SIGTERM"));
child.on("error", (error) => {
  console.error("[dev:electron:hot] 无法启动 Electron", error);
  process.exit(1);
});
child.on("exit", (code, signal) => {
  process.exit(code ?? (signal ? 1 : 0));
});
