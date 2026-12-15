/**
 * 外部客户端（CLI 等）怎么找到 host。
 *
 * 桌面端不监听 HTTP（见 contract/protocol.ts）：endpoint 与 launch token 只在宿主与
 * Electron 主进程之间流传。对外只留一条「同用户可读的文件」：
 *
 *   ~/.piforge/host-<pid>.json  →  { endpoint, token, pid, startedAt }
 *
 * 一个文件一台 host：多实例不互相覆盖，CLI 按 pid 是否存活挑活的、取最新的那个。
 * 权限 0600 / 目录 0700，与命名管道「同用户才能用」是同一个边界。
 */
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface HostDiscovery {
  endpoint: string;
  token: string;
  pid: number;
  startedAt: number;
}

/** 测试与多用户场景可用 PIFORGE_DISCOVERY_DIR 指到别处。 */
export function discoveryDir(): string {
  return process.env.PIFORGE_DISCOVERY_DIR?.trim() || join(homedir(), ".piforge");
}

function discoveryFile(pid: number): string {
  return join(discoveryDir(), `host-${pid}.json`);
}

export function writeDiscovery(entry: HostDiscovery): void {
  const dir = discoveryDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = discoveryFile(entry.pid);
  writeFileSync(file, JSON.stringify(entry), { mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {
    /* Windows 上没有 POSIX 权限位，目录 ACL 已经是同用户 */
  }
}

export function removeDiscovery(pid: number): void {
  try {
    unlinkSync(discoveryFile(pid));
  } catch {
    /* 重启后可能已被清掉 */
  }
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM = 进程在，只是不属于当前用户
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** 挑一台活着的 host（取 startedAt 最新的），顺手清掉 pid 已死的残留文件。 */
export function findLiveDiscovery(): HostDiscovery | null {
  const dir = discoveryDir();
  if (!existsSync(dir)) return null;
  let best: HostDiscovery | null = null;
  for (const name of readdirSync(dir)) {
    if (!/^host-\d+\.json$/.test(name)) continue;
    const file = join(dir, name);
    try {
      const entry = JSON.parse(readFileSync(file, "utf8")) as HostDiscovery;
      if (typeof entry?.endpoint !== "string" || typeof entry?.token !== "string") continue;
      if (!isPidAlive(entry.pid)) {
        try {
          unlinkSync(file);
        } catch {
          /* 别的进程先清了 */
        }
        continue;
      }
      if (!best || entry.startedAt > best.startedAt) best = entry;
    } catch {
      continue;
    }
  }
  return best;
}
