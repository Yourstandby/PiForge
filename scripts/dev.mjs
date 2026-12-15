#!/usr/bin/env node
/**
 * Dev orchestrator: Agent Host + Next.js dev server.
 *
 * The Agent Host is a plain Node process (no Electron APIs), so the browser
 * development flow can use the exact same isolation as the desktop app.
 * The endpoint is stable for the lifetime of this script; the token is shared
 * with Next through the environment and never written to disk.
 */
import { spawn } from "node:child_process";
import { spawnNodeHost } from "./lib/host-spawn.mjs";
import { devServerHeapMb, ensureHeapFloor, nodeChildEnv } from "./lib/node-env.mjs";
import { scrubInheritedHostEnvInPlace } from "./lib/host-env-scrub.mjs";
import { describeBlocker, resolveDevPort } from "./lib/dev-port.mjs";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, watch } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const hostEntry = path.join(repoRoot, "agent-host", "dist", "agent-host", "index.js");
const hostBuildScript = path.join(repoRoot, "scripts", "build-agent-host.mjs");
const nextBin = path.join(repoRoot, "node_modules", "next", "dist", "bin", "next");
// 自己也可能被宿主塞进小堆（next dev 要编译整棵树）：不够就带大堆重开一次。
const floor = ensureHeapFloor();
if (floor.restarted) process.exit(floor.status ?? 1);

const requestedPort = process.env.PORT?.trim() || "30141";
const HOST_READY_TIMEOUT_MS = 10_000;

function createEndpoint() {
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\piforge-agent-${randomBytes(16).toString("hex")}`;
  }
  const dir = path.join(tmpdir(), `piforge-${process.getuid?.() ?? "user"}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return path.join(dir, "agent-host.sock");
}

// 在 PiForge 自己的终端里跑时，会继承正在运行的 App 的 endpoint/token —— 那是它已经
// 监听着的命名管道，这里的 Host 抢同一个必然 EADDRINUSE（表现：引擎起不来、UI 全 502）。
const scrubbedHostEnv = scrubInheritedHostEnvInPlace();
if (scrubbedHostEnv.length > 0) {
  console.log(`[dev] 已剥掉继承的宿主变量：${scrubbedHostEnv.join(", ")}（要保留设 PIFORGE_DEV_KEEP_HOST_ENV=1）`);
}

// 端口先落地：端口抢不到时连 Host 都别起（否则白建一遍 dist、白起一个还要回滚的进程）。
const devPort = await resolveDevPort({
  port: Number(requestedPort),
  repoRoot,
  allowKill: process.env.PIFORGE_DEV_PORT_KILL === "1",
}).catch((error) => {
  console.error(`[dev] 端口不可用：${error instanceof Error ? error.message : String(error)}`);
  console.error("[dev] 换一个端口：PORT=30150 npm run dev");
  process.exit(1);
});
const port = String(devPort.port);
if (devPort.action !== "free") {
  if (devPort.blockers.length === 0) {
    console.warn(`[dev] 端口 ${devPort.requestedPort} 已被占用（查不到占用者），改用 ${port}`);
  } else {
    for (const blocker of devPort.blockers) {
      console.warn(`[dev] 端口 ${devPort.requestedPort} 被占用：${describeBlocker(blocker)}`);
    }
    console.warn(
      devPort.action === "reclaimed"
        ? `[dev] 已结束本仓库残留的 dev server，继续用 ${port}`
        : `[dev] 改用端口 ${port}（先关掉旧实例即可保住 ${devPort.requestedPort}；` +
            "PIFORGE_DEV_PORT_KILL=1 可自动清掉本仓库残留的 dev server）",
    );
  }
}

const endpoint = process.env.PIFORGE_AGENT_ENDPOINT?.trim() || createEndpoint();
const token = process.env.PIFORGE_AGENT_TOKEN?.trim() || randomBytes(32).toString("hex");

let host = null;
let next = null;
let shuttingDown = false;
/** 我们自己 kill 掉的 host（重启中）不该打「Host 意外退出」的警告。 */
let expectedHostExit = false;

function stopChildren(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of [next, host]) {
    if (child && child.exitCode === null) {
      try {
        child.kill();
      } catch {
        // Already gone.
      }
    }
  }
  setTimeout(() => process.exit(code), 300);
}

process.on("SIGINT", () => stopChildren(130));
process.on("SIGTERM", () => stopChildren(143));
process.on("exit", () => {
  for (const child of [next, host]) {
    if (child && child.exitCode === null) {
      try {
        child.kill();
      } catch {
        // Best effort during process teardown.
      }
    }
  }
});

function startHost() {
  if (!existsSync(hostEntry)) {
    console.warn(`[dev] Agent Host build missing: ${hostEntry}`);
    console.warn("[dev] Run `npm run build:agent-host`, starting Next.js without the host.");
    return null;
  }

  console.log(`[dev] Starting Agent Host (endpoint: ${endpoint})`);
  const child = spawnNodeHost({
    entry: hostEntry,
    cwd: repoRoot,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PIFORGE_AGENT_ENDPOINT: endpoint,
      PIFORGE_AGENT_TOKEN: token,
    },
  });
  child.stdout.pipe(process.stdout);
  child.stderr.pipe(process.stderr);
  child.once("exit", (code, signal) => {
    const expected = expectedHostExit;
    expectedHostExit = false;
    if (!shuttingDown && !expected) {
      console.warn(`[dev] Agent Host exited (code=${code}, signal=${signal ?? "none"}); Next.js keeps running without it.`);
    }
  });
  return child;
}

function waitForHostReady(child) {
  if (!child) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = (ready, detail) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      child.stdout.off("data", onData);
      if (!ready) console.warn(`[dev] Agent Host not ready: ${detail}`);
      resolve(ready);
    };
    const onData = (chunk) => {
      if (chunk.toString("utf8").includes("[agent-host] ready")) finish(true);
    };
    child.stdout.on("data", onData);
    child.once("exit", (code) => finish(false, `exited with code ${code}`));
    timer = setTimeout(() => finish(false, `timeout after ${HOST_READY_TIMEOUT_MS}ms`), HOST_READY_TIMEOUT_MS);
  });
}

function startNext(hostReady) {
  // 开发服务器只要「够跑」，不要「够 build」：见 DEFAULT_DEV_SERVER_HEAP_MB 的注释。
  const devHeapMb = devServerHeapMb(process.env);
  const env = nodeChildEnv(
    {
      ...process.env,
      NODE_ENV: process.env.NODE_ENV ?? "development",
      PORT: port,
      NEXT_TELEMETRY_DISABLED: "1",
    },
    { heapMb: devHeapMb },
  );
  if (hostReady) {
    env.PIFORGE_AGENT_ENDPOINT = endpoint;
    env.PIFORGE_AGENT_TOKEN = token;
  }

  console.log(`[dev] Starting Next.js on port ${port} (heap cap ${devHeapMb} MB)`);
  const child = spawn(process.execPath, [nextBin, "dev", "-p", port], {
    cwd: repoRoot,
    stdio: "inherit",
    env,
  });
  child.once("exit", (code, signal) => {
    console.log(`[dev] Next.js exited (code=${code}, signal=${signal ?? "none"})`);
    if (code) {
      console.warn(`[dev] 若上面是 EADDRINUSE，说明 ${port} 在探测之后又被抢占：PORT=30150 npm run dev`);
    }
    stopChildren(code ?? 0);
  });
  child.once("error", (error) => {
    console.error("[dev] Failed to start Next.js", error);
    stopChildren(1);
  });
  return child;
}

// ---------------------------------------------------------------------------
// Agent Host 热重建：改 agent-host/*.ts → 重建 dist → 重启 Host（同一 endpoint/token）
// ---------------------------------------------------------------------------
/**
 * Host 是普通 Node 进程、没有 HMR，但 endpoint / token 在整个 dev 会话里固定，
 * 所以「重建 dist + 换一个进程」对渲染进程等于一次断线重连（host-state 事件会
 * 把 UI 从"引擎重启中"带回就绪），不必重启 next dev、更不必刷新窗口。
 *
 * 关掉：PIFORGE_DEV_WATCH=0。
 */
const WATCH_ENABLED = process.env.PIFORGE_DEV_WATCH !== "0";
const REBUILD_DEBOUNCE_MS = 300;
/** 构建会重写 api-routes.generated.ts：构建刚结束的这段时间里的事件一律忽略，免得自激。 */
const REBUILD_COOLDOWN_MS = 1_500;

let rebuildTimer = null;
let rebuildInFlight = false;
let rebuildQueued = false;
let ignoreEventsUntil = 0;

function isWatchedHostFile(absolutePath) {
  const rel = path.relative(repoRoot, absolutePath).split(path.sep).join("/");
  // lib/ 与 contract/ 被 agent-host 直接 import 并编进 dist：只监听 agent-host/ 的话，
  // 改 lib 就要手动 build 才生效（api 层与 host 用的是两份产物，容易以为改了没用）。
  const inScope = rel.startsWith("agent-host/") || rel.startsWith("lib/") || rel.startsWith("contract/");
  if (!inScope || rel.startsWith("..")) return false;
  if (/(^|\/)dist(-[^/]*)?\//.test(rel)) return false;
  if (rel.includes("/node_modules/")) return false;
  if (rel.endsWith(".test.ts")) return false;
  // 构建产物：由 generate-api-routes 写回源码树，监听它等于监听自己。
  if (rel.endsWith("api-routes.generated.ts")) return false;
  return /\.(ts|mts|json)$/.test(rel);
}

function scheduleHostRebuild(reason) {
  if (shuttingDown || !WATCH_ENABLED) return;
  if (Date.now() < ignoreEventsUntil) return;
  if (rebuildTimer) clearTimeout(rebuildTimer);
  rebuildTimer = setTimeout(() => {
    rebuildTimer = null;
    void rebuildHost(reason);
  }, REBUILD_DEBOUNCE_MS);
}

function runHostBuild() {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [hostBuildScript], {
      cwd: repoRoot,
      stdio: "inherit",
      env: nodeChildEnv(process.env),
      windowsHide: true,
    });
    child.once("error", (error) => {
      console.error("[dev] 无法运行 agent-host 构建", error);
      resolve(1);
    });
    child.once("exit", (code) => resolve(code ?? 1));
  });
}

async function restartHost() {
  const previous = host;
  host = null;
  if (previous && previous.exitCode === null) {
    expectedHostExit = true;
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 3_000);
      previous.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        previous.kill();
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
  }
  if (shuttingDown) return;
  host = startHost();
  console.log("[dev] Agent Host 已重启（同一 endpoint/token，渲染进程自动重连）");
}

async function rebuildHost(reason) {
  if (rebuildInFlight) {
    rebuildQueued = true;
    return;
  }
  rebuildInFlight = true;
  console.log(`[dev] agent-host 变更（${reason}），重建并重启 Host…`);
  try {
    const code = await runHostBuild();
    if (code !== 0) {
      console.warn(`[dev] agent-host 构建失败（exit ${code}），继续跑旧进程`);
      return;
    }
    await restartHost();
  } finally {
    ignoreEventsUntil = Date.now() + REBUILD_COOLDOWN_MS;
    rebuildInFlight = false;
    if (rebuildQueued) {
      rebuildQueued = false;
      scheduleHostRebuild("queued");
    }
  }
}

function startHostWatcher() {
  const watchRoots = ["agent-host", "lib", "contract"]
    .map((dir) => path.join(repoRoot, dir))
    .filter((dir) => existsSync(dir));
  if (watchRoots.length === 0) {
    console.warn(`[dev] 找不到 agent-host/ lib/ contract/，跳过 agent-host 热重建`);
    return;
  }
  try {
    for (const watchRoot of watchRoots) {
      const watcher = watch(watchRoot, { recursive: true }, (_event, file) => {
      if (!file) return;
      const absolute = path.resolve(watchRoot, file.toString());
      if (!isWatchedHostFile(absolute)) return;
      scheduleHostRebuild(path.relative(repoRoot, absolute).split(path.sep).join("/"));
    });
    watcher.on("error", (error) => {
      console.warn("[dev] agent-host 监听中断（保存仍需手动 npm run build:agent-host）", error);
    });
    watcher.unref();
    }

    // api-router 的路由表由这个脚本生成：它自己变了也要重建。
    const generateScript = path.join(repoRoot, "scripts", "generate-api-routes.mjs");
    if (existsSync(generateScript)) {
      const generateWatcher = watch(generateScript, () =>
        scheduleHostRebuild("scripts/generate-api-routes.mjs")
      );
      generateWatcher.on("error", () => {});
      generateWatcher.unref();
    }
    console.log("[dev] 监听 agent-host/ lib/ contract/：改 .ts 自动重建 dist 并重启 Host（PIFORGE_DEV_WATCH=0 关闭）");
  } catch (error) {
    // Linux 上 recursive 监听在个别内核/FUSE 挂载会抛 ENOSYS：降级成「不热重启」而不是崩掉 dev。
    console.warn("[dev] 无法递归监听 agent-host/，本次不启用热重建", error);
  }
}

host = startHost();
const hostReady = await waitForHostReady(host);
if (hostReady) console.log("[dev] Agent Host ready; starting Next.js");
next = startNext(hostReady);
if (WATCH_ENABLED) startHostWatcher();
