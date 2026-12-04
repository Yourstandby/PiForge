/**
 * 打包互斥锁 + 陈旧产物清理（只服务 `release/` 这一处输出目录）。
 *
 * 为什么要有：`app.asar` 是**先写头、后写数据**的归档，一旦写入过程被打断，或者
 * 两个 electron-builder 同时往同一个 `release/win-unpacked` 写，就会得到一种
 * 「长度全对、内容整体错位」的坏包：Electron 在 `main.js` 跑第一行之前就退出，
 * 双击没反应。2026-12-01 丢的那个包就是这种形状（68 个文件 66 个 SHA256 对不上，
 * 数据区整体后移 22204 字节），见 `scripts/lib/packaged-asar-integrity.mjs`。
 *
 * 所以打包入口做两件事：
 *   1. **互斥**：`release/.pack.lock` 里记 pid；锁还在且持有者活着就拒绝第二个构建。
 *      持有者已经退出（Ctrl-C / 崩溃 / 被杀）的锁算陈旧锁，直接接管。
 *   2. **清干净**：开跑前删掉上一次的 unpacked 目录（`win-unpacked` / `mac` /
 *      `linux-unpacked` …）。electron-builder 自己未必清，残留的半成品 asar
 *      会被下一次 `--dir` 复用。
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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

/**
 * 删掉 `release/` 下的 unpacked 目录，保留安装包等产物（`*.exe` / `*.zip` / `*.dmg`）。
 *
 * @param {string} releaseDir
 * @param {{ log?: (message: string) => void }} [options]
 * @returns {string[]} 被删掉的目录名
 */
export function cleanUnpackedOutputs(releaseDir, options = {}) {
  if (!existsSync(releaseDir)) return [];
  const removed = [];
  for (const entry of readdirSync(releaseDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !isUnpackedDirName(entry.name)) continue;
    rmSync(path.join(releaseDir, entry.name), { recursive: true, force: true });
    removed.push(entry.name);
  }
  if (removed.length > 0) {
    (options.log ?? (() => {}))(`[pack] 已清理上次的 unpacked 产物：${removed.join("、")}`);
  }
  return removed;
}
