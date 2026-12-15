/**
 * 仓库卡分支快照的本地缓存：打开会话时先画上次的分支/同步数字，
 * /api/git/sync 在后台刷新（Windows 上 git 冷启动总计 >1s）。
 */
const CACHE_PREFIX = "piforge:repo-sync:";

type StorageLike = Pick<Storage, "getItem" | "setItem">;

function defaultStorage(): StorageLike | null {
  return typeof window === "undefined" ? null : window.localStorage;
}

export function readCachedGitSync<T>(cwd: string | null | undefined, storage: StorageLike | null = defaultStorage()): T | null {
  if (!cwd || !storage) return null;
  try {
    const raw = storage.getItem(CACHE_PREFIX + cwd);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as T) : null;
  } catch {
    return null;
  }
}

export function writeCachedGitSync(cwd: string | null | undefined, snapshot: unknown, storage: StorageLike | null = defaultStorage()): void {
  if (!cwd || !storage) return;
  try {
    storage.setItem(CACHE_PREFIX + cwd, JSON.stringify(snapshot));
  } catch {
    // localStorage 满了/被禁用：缓存只是首屏加速，丢了不影响功能
  }
}
