/**
 * dev 端口占用诊断（`npm run dev` 起不来时最常见的原因）。
 *
 * 踩过的坑：上一个 `next dev` 没退干净（Ctrl-C 只杀到外层 npm、终端被关、任务管理器
 * 只结束了父进程），30141 仍被占着。`scripts/dev.mjs` 把端口原样丢给 Next，Next 自己
 * listen 失败后只吐一句 `Error: listen EADDRINUSE: address already in use :::30141` + 栈，
 * 编排器再补一句 `[dev] Next.js exited (code=1, signal=none)`。用户看到的是崩溃，
 * 而不是「谁占着」和「怎么继续」。
 *
 * 策略（按安全程度排）：
 *   1. 端口空闲 → 原样用；
 *   2. 被占用 → 报出占用者（PID / 进程名 / 命令行，尽力而为），然后**顺延**到下一个空闲
 *      端口，dev 照常跑起来。默认绝不杀进程：30141 上可能是正在运行的桌面 App 的 Next
 *      server，也可能是别的仓库里起的东西，杀掉等于把别人的服务打瘫。
 *   3. 只有显式设 `PIFORGE_DEV_PORT_KILL=1`，且占用者**确认是本仓库的 dev server**
 *      （命令行含本仓库根 + `next ... dev` / `scripts/dev.mjs`）时，才结束它并继续用原端口。
 *
 * 端口扫描全部走平台命令（netstat / lsof / ss / tasklist / wmic），失败一律降级成
 * 「查不到占用者」而不是抛错 —— 诊断信息不值得让 dev 起不来。
 */
import { spawnSync } from "node:child_process";
import net from "node:net";
import process from "node:process";

/** 单条探测命令的超时：诊断是辅助手段，卡住比查不到更糟。 */
export const PROBE_TIMEOUT_MS = 4000;

const LISTEN_STATE = /\bLISTEN(?:ING)?\b/i;

/** 统一的子进程出口：永远不抛，失败信息塞进返回值。 */
export function runCommand(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    windowsHide: true,
    timeout: options.timeoutMs ?? PROBE_TIMEOUT_MS,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    status: result.status ?? -1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    failed: Boolean(result.error),
  };
}

/** `TCP  0.0.0.0:30141  0.0.0.0:0  LISTENING  1234` / `TCP  [::]:30141  [::]:0  LISTENING  1234` */
export function parseNetstatListeners(output, port) {
  const wanted = Number(port);
  const found = new Set();
  for (const raw of String(output ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || !LISTEN_STATE.test(line)) continue;
    const cols = line.split(/\s+/);
    if (cols.length < 4) continue;
    if (portOfAddress(cols[1]) !== wanted) continue;
    const pid = Number(cols[cols.length - 1]);
    if (Number.isInteger(pid) && pid > 0) found.add(pid);
  }
  return [...found];
}

/** `lsof -t` 的输出：一行一个 PID。 */
export function parseLsofPidList(output) {
  const found = new Set();
  for (const raw of String(output ?? "").split(/\r?\n/)) {
    const pid = Number(raw.trim());
    if (Number.isInteger(pid) && pid > 0) found.add(pid);
  }
  return [...found];
}

/** `ss -ltnp`：端口在第 3 列，进程在 `users:(("node",pid=1234,fd=21))`。 */
export function parseSsListeners(output, port) {
  const wanted = Number(port);
  const found = new Set();
  for (const raw of String(output ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const cols = line.split(/\s+/);
    if (!cols.some((col) => portOfAddress(col) === wanted)) continue;
    for (const match of line.matchAll(/pid=(\d+)/g)) {
      const pid = Number(match[1]);
      if (pid > 0) found.add(pid);
    }
  }
  return [...found];
}

/** `0.0.0.0:30141` / `[::]:30141` / `127.0.0.1:30141` → 30141；解析不出返回 null。 */
export function portOfAddress(address) {
  const text = String(address ?? "");
  const idx = text.lastIndexOf(":");
  if (idx < 0) return null;
  const port = Number(text.slice(idx + 1));
  return Number.isInteger(port) && port >= 0 && port <= 65535 ? port : null;
}

/**
 * 占用者是不是**本仓库的 dev server**（唯一允许自动结束的对象）。
 *
 * `next dev` 与打包版的 `next start` / `start-server.js` 命令行长得很像，但后者是
 * 正在运行的桌面 App 的本地服务 —— 杀了 App 立刻 502，所以只认 dev 那两种形态。
 */
export function isOwnRepoDevServer(input) {
  const commandLine = normalizeSlashes(input?.commandLine).toLowerCase();
  const repoRoot = normalizeSlashes(input?.repoRoot).toLowerCase().replace(/\/+$/, "");
  if (!commandLine || !repoRoot) return false;
  // 仓库根要做边界匹配，否则 `D:/Pi/PiForge2` 也会被当成同一个仓库。
  const atRoot = commandLine.includes(`${repoRoot}/`) || commandLine.endsWith(repoRoot);
  if (!atRoot) return false;
  if (/\bnext\s+dev\b/.test(commandLine)) return true;
  // `next dev` 的服务端常常是**另一个**子进程，命令行里根本没有 "dev" 字样：
  // `node <repo>/node_modules/next/dist/server/lib/start-server.js`。打包版跑的是
  // `<resources>/standalone/server.js`，路径不含 node_modules，所以这条不会误杀 App。
  if (/node_modules[\/]next[\/]dist[\/]server[\/]lib[\/]start-server\.js/.test(commandLine)) return true;
  return /scripts[\/]dev\.mjs/.test(commandLine);
}

/** 端口能否 listen（IPv6 与 IPv4 各探一次：Next 默认绑 `::` 双栈）。 */
export async function isPortFree(port, deps = {}) {
  const probe = deps.probe ?? tryBind;
  const numeric = Number(port);
  if (!Number.isInteger(numeric) || numeric <= 0) return false;
  if (!(await probe(numeric, "::"))) return false;
  return probe(numeric, "0.0.0.0");
}

/** 谁在监听这个端口（win32 用 netstat，POSIX 用 lsof，退化到 ss）。 */
export function listListeningPids(port, deps = {}) {
  const platform = deps.platform ?? process.platform;
  const run = deps.run ?? runCommand;
  if (platform === "win32") {
    return parseNetstatListeners(run("netstat", ["-ano", "-p", "TCP"]).stdout, port);
  }
  const lsof = run("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"]);
  if (!lsof.failed && lsof.status === 0) return parseLsofPidList(lsof.stdout);
  return parseSsListeners(run("ss", ["-ltnp"]).stdout, port);
}

/** PID → { pid, name, commandLine }，取不到就留 null（诊断信息，不值得抛错）。 */
export function describeProcess(pid, deps = {}) {
  const platform = deps.platform ?? process.platform;
  const run = deps.run ?? runCommand;
  const numeric = Number(pid);
  if (!Number.isInteger(numeric) || numeric <= 0) return { pid: numeric, name: null, commandLine: null };
  if (platform === "win32") {
    const name = parseTasklistName(run("tasklist", ["/FI", `PID eq ${numeric}`, "/NH", "/FO", "CSV"]).stdout);
    return { pid: numeric, name, commandLine: win32CommandLine(numeric, run) };
  }
  const ps = run("ps", ["-o", "pid=,comm=,command=", "-p", String(numeric)]);
  const match = /^\s*(\d+)\s+(\S+)\s+(.*)$/m.exec(ps.stdout);
  if (!match) return { pid: numeric, name: null, commandLine: null };
  return { pid: numeric, name: match[2] ?? null, commandLine: (match[3] ?? "").trim() || null };
}

/** 结束进程树（仅在 `PIFORGE_DEV_PORT_KILL=1` 且确认是本仓库 dev server 时调用）。 */
export function killProcessTree(pid, deps = {}) {
  const platform = deps.platform ?? process.platform;
  const run = deps.run ?? runCommand;
  const numeric = Number(pid);
  if (!Number.isInteger(numeric) || numeric <= 0) return false;
  if (platform === "win32") return run("taskkill", ["/PID", String(numeric), "/T", "/F"]).status === 0;
  run("pkill", ["-TERM", "-P", String(numeric)]);
  try {
    process.kill(numeric, "SIGTERM");
    return true;
  } catch {
    return false;
  }
}

/**
 * 决定 dev server 实际用哪个端口。
 *
 * 返回 `{ port, requestedPort, action, blockers }`：
 *   - `action: "free"`：端口本来就空闲；
 *   - `action: "shifted"`：被占用，顺延到 `port`；
 *   - `action: "reclaimed"`：结束了自己残留的 dev server，仍是 `requestedPort`。
 * 全部探不到空闲端口时抛错（调用方打印一行人话再退出，不要栈）。
 */
export async function resolveDevPort(input = {}) {
  const requested = Number(input.port);
  if (!Number.isInteger(requested) || requested <= 0 || requested > 65535) {
    throw new Error(`dev 端口非法：${input.port}`);
  }
  const repoRoot = input.repoRoot ?? process.cwd();
  const deps = { platform: input.platform, run: input.run };
  const free = input.isPortFree ?? isPortFree;
  const allowKill = input.allowKill === true;
  const maxAttempts = Math.max(1, Number(input.maxAttempts ?? 10));
  const retries = Math.max(1, Number(input.retries ?? 20));
  const delayMs = Math.max(0, Number(input.delayMs ?? 150));

  if (await free(requested)) {
    return { port: requested, requestedPort: requested, action: "free", blockers: [] };
  }

  const blockers = collectBlockers(requested, {
    platform: input.platform,
    run: input.run,
    list: input.listListeningPids,
    describe: input.describeProcess,
  });

  if (allowKill) {
    const kill = input.killProcessTree ?? killProcessTree;
    const own = blockers.filter((blocker) =>
      isOwnRepoDevServer({ commandLine: blocker.commandLine, repoRoot }),
    );
    if (own.length > 0 && own.some((blocker) => kill(blocker.pid, deps))) {
      if (await waitForPortFree(requested, free, retries, delayMs)) {
        return { port: requested, requestedPort: requested, action: "reclaimed", blockers };
      }
    }
  }

  for (let attempt = 1; attempt < maxAttempts; attempt += 1) {
    const candidate = requested + attempt;
    if (candidate > 65535) break;
    if (await free(candidate)) {
      return { port: candidate, requestedPort: requested, action: "shifted", blockers };
    }
  }

  const detail = blockers.map((blocker) => describeBlocker(blocker)).join("；");
  throw new Error(
    `${requested}–${Math.min(65535, requested + maxAttempts - 1)} 都被占用` +
      (detail ? `；${requested} 的占用者：${detail}` : ""),
  );
}

/** 一行描述占用者：`PID 1234 (node.exe) — node ... next dev -p 30141`。 */
export function describeBlocker(blocker) {
  const name = blocker?.name ? ` (${blocker.name})` : "";
  const commandLine = blocker?.commandLine ? ` — ${blocker.commandLine}` : "";
  return `PID ${blocker?.pid ?? "?"}${name}${commandLine}`;
}

function collectBlockers(port, deps) {
  const list = deps.list ?? listListeningPids;
  const describe = deps.describe ?? describeProcess;
  const call = (fn, args) => {
    try {
      return fn(...args);
    } catch {
      return null;
    }
  };
  const pids = call(list, [port, { platform: deps.platform, run: deps.run }]) ?? [];
  return pids.map((pid) =>
    call(describe, [pid, { platform: deps.platform, run: deps.run }]) ?? {
      pid: Number(pid),
      name: null,
      commandLine: null,
    },
  );
}

async function waitForPortFree(port, free, retries, delayMs) {
  for (let attempt = 0; attempt < retries; attempt += 1) {
    if (await free(port)) return true;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  return false;
}

function tryBind(port, host, timeoutMs = 1000) {
  return new Promise((resolve) => {
    const server = net.createServer();
    let settled = false;
    const settle = (free) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        server.close();
      } catch {
        // 已经关掉了。
      }
      resolve(free);
    };
    const timer = setTimeout(() => settle(false), timeoutMs);
    timer.unref?.();
    server.once("error", (error) => {
      const code = error?.code;
      // 只有「真的被别人占着」才算不空闲；地址族不可用等环境问题不能拦住 dev。
      settle(code !== "EADDRINUSE" && code !== "EACCES");
    });
    server.listen({ port, host, exclusive: true }, () => settle(true));
  });
}

function normalizeSlashes(value) {
  return String(value ?? "").replace(/\\/g, "/");
}

/** `"node.exe","12345","Console","1","50,000 K"` → `node.exe`（找不到进程时返回 null）。 */
function parseTasklistName(output) {
  for (const raw of String(output ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith('"')) continue;
    const name = line.slice(1).split('"')[0].trim();
    if (name && !/^\d+$/.test(name)) return name;
  }
  return null;
}

function win32CommandLine(pid, run) {
  const wmic = run("wmic", ["process", "where", `processId=${pid}`, "get", "commandline", "/value"]);
  const fromWmic = /CommandLine=(.+)/i.exec(wmic.stdout);
  if (fromWmic?.[1]?.trim()) return fromWmic[1].trim();
  // Win11 24H2 起 wmic 可能已移除：退回 PowerShell（约 1s，只在端口被占用时走一次）。
  const ps = run(
    "powershell",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`,
    ],
    { timeoutMs: 8000 },
  );
  const line = ps.stdout.trim();
  return line && !/^\s*$/.test(line) ? line : null;
}
