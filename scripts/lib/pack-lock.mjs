/**
 * 打包互斥锁 + 陈旧产物清理（只服务 `release/` 这一处输出目录）。
 *
 * 为什么要有：`app.asar` 是**先写头、后写数据**的归档，一旦写入过程被打断，或者
 * 两个 electron-builder 同时往同一个 `release/win-unpacked` 写，就会得到一种
 * 「长度全对、内容整体错位」的坏包：Electron 在 `main.js` 跑第一行之前就退出，
 * 双击没反应。2026-12-01 丢的那个包就是这种形状（68 个文件 66 个 SHA256 对不上，
 * 数据区整体后移 22204 字节），见 `scripts/lib/packaged-asar-integrity.mjs`。
 *
 * 所以打包入口做三件事：
 *   1. **互斥**：`release/.pack.lock` 里记 pid；锁还在且持有者活着就拒绝第二个构建。
 *      持有者已经退出（Ctrl-C / 崩溃 / 被杀）的锁算陈旧锁，直接接管。
 *   2. **清干净**：开跑前删掉上一次的 unpacked 目录（`win-unpacked` / `mac` /
 *      `linux-unpacked` …）。electron-builder 自己未必清，残留的半成品 asar
 *      会被下一次 `--dir` 复用。
 *   3. **删不掉也不崩**：最常见的「删不掉」不是权限问题，是**用户正跑着上一次的
 *      `release/win-unpacked/PiForge.exe`**（或托盘残留进程 / 杀软扫描），Windows
 *      不准 unlink 正被映射的 exe/dll，`rmSync` 抛 EPERM。这里先重试，再**整目录
 *      改名成 `<name>.stale-<ts>`**（改名不受文件占用影响），让本次构建拿到一个
 *      干净的输出目录；改名也失败才报错，并直接指出是哪些 pid 占着目录。
 */

import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import process from "node:process";

export const PACK_LOCK_FILENAME = ".pack.lock";

/** 进程是否还活着。`kill(pid, 0)` 只探存在性，不发信号。 */
export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM = 存在但没权限；ESRCH = 不存在。
    return error?.code === "EPERM";
  }
}

/**
 * 拿打包锁。
 *
 * @param {string} releaseDir `release/`（不存在会自动建）
 * @param {{ pid?: number, startedAt?: number }} [options] 测试注入用
 * @returns {{ lockPath: string, release: () => void }}
 * @throws 已有活着的构建持锁时抛出，错误信息里带持有者 pid 和开始时间
 */
export function acquirePackLock(releaseDir, options = {}) {
  const pid = options.pid ?? process.pid;
  const startedAt = options.startedAt ?? Date.now();
  const lockPath = path.join(releaseDir, PACK_LOCK_FILENAME);
  mkdirSync(releaseDir, { recursive: true });

  if (existsSync(lockPath)) {
    const holder = readLock(lockPath);
    if (holder && isProcessAlive(holder.pid)) {
      const since = holder.startedAt ? new Date(holder.startedAt).toISOString() : "未知时间";
      throw new Error(
        `已有打包进程（pid ${holder.pid}，${since} 开始）在写 ${releaseDir}。` +
          "两个 electron-builder 同时写同一个目录会把 app.asar 写坏 —— 等它跑完再来。\n" +
          `确认没有存活构建时，删掉锁文件重试：${lockPath}`,
      );
    }
    rmSync(lockPath, { force: true });
  }

  writeFileSync(lockPath, `${JSON.stringify({ pid, startedAt })}\n`, "utf8");

  let released = false;
  return {
    lockPath,
    release() {
      if (released) return;
      released = true;
      // 只删自己那把：别人的锁被接管后不该被误删。
      const holder = readLock(lockPath);
      if (!holder || holder.pid === pid) rmSync(lockPath, { force: true });
    },
  };
}

function readLock(lockPath) {
  try {
    const parsed = JSON.parse(readFileSync(lockPath, "utf8"));
    return typeof parsed?.pid === "number" ? parsed : null;
  } catch {
    return null;
  }
}

/** unpacked 目录命名（win-unpacked / mac / mac-universal / linux-unpacked …）。 */
function isUnpackedDirName(name) {
  return name.includes("unpacked") || name === "mac" || name.startsWith("mac-") || name === "linux";
}

/** 默认重试节奏（毫秒）：杀软扫描、Explorer 缩略图之类的短占用经常下一秒就消失。 */
const DEFAULT_RETRY_DELAYS_MS = [120, 400, 1000];

/** 这些 errno 才值得重试 / 改名绕开；别的（比如 ENOTDIR）直接抛。 */
const BUSY_CODES = new Set(["EPERM", "EACCES", "EBUSY", "ENOTEMPTY", "EMFILE", "ENFILE"]);

function isBusyError(error) {
  return BUSY_CODES.has(error?.code);
}

/** 同步睡一会儿（打包脚本是同步流程，不想为几百毫秒引入 async）。 */
function sleepSync(ms) {
  if (!(ms > 0)) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * 删掉 `release/` 下的 unpacked 目录，保留安装包等产物（`*.exe` / `*.zip` / `*.dmg`）。
 *
 * 被占用时**不会让构建失败**（见文件头第 3 条）：重试 → 改名成 `.stale-<ts>` →
 * 改名也失败才抛带 pid 的可操作错误。
 *
 * @param {string} releaseDir
 * @param {{
 *   log?: (message: string) => void,
 *   retryDelaysMs?: number[],
 *   remove?: (dir: string) => void,
 *   rename?: (from: string, to: string) => void,
 *   findBlockers?: (dir: string) => { pid: number, path: string }[],
 *   killProcesses?: (processes: { pid: number, path: string }[]) => void,
 * }} [options] 除 `log` 外都是测试注入用
 * @returns {string[]} 被清掉（或改名挪走）的目录名
 */
export function cleanUnpackedOutputs(releaseDir, options = {}) {
  if (!existsSync(releaseDir)) return [];
  const log = options.log;
  const removed = [];
  for (const entry of readdirSync(releaseDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !isUnpackedDirName(entry.name)) continue;
    const target = path.join(releaseDir, entry.name);
    const outcome = removeUnpackedDir(target, options);
    removed.push(entry.name);
    if (outcome.staleName) {
      log?.(
        `[pack] ${entry.name} 有进程占用，已改名成 ${outcome.staleName} 让本次构建继续；` +
          "关掉那个进程后可手动删掉它（下次打包也会顺手清）。",
      );
    }
  }
  if (removed.length > 0) {
    log?.(`[pack] 已清理上次的 unpacked 产物：${removed.join("、")}`);
  }
  return removed;
}

/**
 * @returns {{ staleName: string | null }} 正常删除时 `staleName` 为 null
 */
function removeUnpackedDir(dir, options) {
  const remove = options.remove ?? ((target) => rmSync(target, { recursive: true, force: true }));
  const rename = options.rename ?? ((from, to) => renameSync(from, to));
  const findBlockers = options.findBlockers ?? findBlockingProcesses;
  const kill = options.killProcesses ?? killProcesses;
  const delays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;

  const busyError = tryRemove(dir, remove, delays);
  if (!busyError) return { staleName: null };

  // 重试到底还是被占：把整棵目录改名挪走。改名只动目录项，不受映射中的 exe 影响，
  // 于是 electron-builder 拿到的是干净的新目录，不会复用半成品 asar。
  const stalePath = stalePathFor(dir);
  try {
    rename(dir, stalePath);
  } catch (renameError) {
    const blockers = safeFindBlockers(findBlockers, dir);
    // 重试 + 改名都不行 = 真有进程把这个目录锁死了（exe 被映射时 Windows 连
    // 目录改名都拒 EBUSY）。用户显式允许时直接结束它们再删一次。
    if (blockers.length > 0 && shouldKillBlockers()) {
      kill(blockers);
      if (!tryRemove(dir, remove, delays)) return { staleName: null };
    }
    throw packBusyError(dir, busyError, blockers, renameError);
  }

  // 挪走的目录顺手再删一次，删不掉就留着（下次打包会再试）。
  try {
    remove(stalePath);
    return { staleName: null };
  } catch {
    return { staleName: path.basename(stalePath) };
  }
}

function tryRemove(dir, remove, delays) {
  let lastError;
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    if (attempt > 0) sleepSync(delays[attempt - 1]);
    try {
      remove(dir);
      return null;
    } catch (error) {
      if (!isBusyError(error)) throw error;
      lastError = error;
    }
  }
  return lastError;
}

/** `<dir>.stale-<ts>-<pid>`：带 pid 防止同一毫秒撞名。 */
function stalePathFor(dir) {
  const stamp = `${Date.now()}-${process.pid}`;
  let candidate = `${dir}.stale-${stamp}`;
  let index = 1;
  while (existsSync(candidate)) {
    candidate = `${dir}.stale-${stamp}-${index}`;
    index += 1;
  }
  return candidate;
}

function safeFindBlockers(findBlockers, dir) {
  try {
    const blockers = findBlockers(dir);
    return Array.isArray(blockers) ? blockers : [];
  } catch {
    // 探测失败不该盖掉真正的错误。
    return [];
  }
}

function packBusyError(dir, busyError, blockers, renameError) {
  const detail = busyError?.code ?? busyError?.message ?? "未知错误";
  const who =
    blockers.length > 0
      ? `占用者：${blockers
          .map((blocker) => `pid ${blocker.pid}${blocker.path ? `（${blocker.path}）` : ""}`)
          .join("、")}`
      : "通常是该目录里正在运行的 PiForge.exe / DLL 被进程或杀毒软件锁住";
  const killHint =
    blockers.length > 0
      ? `\n确认可以关掉时：设置 PIFORGE_PACK_KILL_BLOCKERS=1 重跑（会自动结束它们），` +
        `或自己执行 ${blockers.map((blocker) => `taskkill /PID ${blocker.pid} /T /F`).join("、")}`
      : "";
  return new Error(
    `清理 ${dir} 失败（${detail}），改名绕开也失败（${renameError?.code ?? renameError?.message}）。\n` +
      `${who}\n` +
      "关掉正在运行的 PiForge（含托盘残留进程）后重试，或手动删掉该目录。" +
      killHint,
  );
}

/** 默认不动用户的进程；`PIFORGE_PACK_KILL_BLOCKERS=1` 才自动清场。 */
function shouldKillBlockers() {
  const flag = process.env.PIFORGE_PACK_KILL_BLOCKERS;
  return flag === "1" || flag === "true";
}

function killProcesses(processes) {
  if (process.platform !== "win32") {
    for (const entry of processes) {
      try {
        process.kill(entry.pid, "SIGKILL");
      } catch {
        // 早就退了 / 没权限都无所谓，后面重试会告诉结果。
      }
    }
    return;
  }
  for (const entry of processes) {
    spawnSync("taskkill", ["/PID", String(entry.pid), "/T", "/F"], {
      stdio: "ignore",
      timeout: 15000,
      windowsHide: true,
    });
  }
  // 让 Windows 收完句柄，否则紧接着的 rm 还会 EBUSY。
  sleepSync(300);
}

/** 列出 ExecutablePath 落在 `dir` 下面的进程（Windows；其它平台返回空数组）。 */
function findBlockingProcesses(dir) {
  if (process.platform !== "win32") return [];
  const normalizedDir = normalizeWindowsPath(dir);
  const prefix = normalizedDir.endsWith("\\") ? normalizedDir : `${normalizedDir}\\`;
  return listWindowsProcesses().filter((entry) => {
    const executable = normalizeWindowsPath(entry.path);
    return executable === normalizedDir || executable.startsWith(prefix);
  });
}

function normalizeWindowsPath(value) {
  if (typeof value !== "string") return "";
  return path
    .resolve(value.replace(/^\\\\\?\\/, ""))
    .replace(/\//g, "\\")
    .toLowerCase();
}

/** 尽力而为：拿不到（无 PowerShell / 超时 / 权限）就返回空数组。 */
function listWindowsProcesses() {
  const script = [
    "$ErrorActionPreference='SilentlyContinue'",
    'Get-CimInstance Win32_Process -Filter "ExecutablePath is not null" | ' +
      'ForEach-Object { "$($_.ProcessId)`t$($_.ExecutablePath)" }',
  ].join("; ");
  try {
    const result = spawnSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { encoding: "utf8", timeout: 15000, windowsHide: true },
    );
    if (result.status !== 0 || typeof result.stdout !== "string") return [];
    const entries = [];
    for (const line of result.stdout.split(/\r?\n/)) {
      const tab = line.indexOf("\t");
      if (tab <= 0) continue;
      const pid = Number.parseInt(line.slice(0, tab).trim(), 10);
      const executablePath = line.slice(tab + 1).trim();
      if (!Number.isInteger(pid) || !executablePath) continue;
      entries.push({ pid, path: executablePath });
    }
    return entries;
  } catch {
    return [];
  }
}
