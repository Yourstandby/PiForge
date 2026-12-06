"use client";

/**
 * 黑板页缓存：切走再切回面板时先用上次的游标立刻出画面，再按 since=head 增量补齐。
 *
 * 只缓存最近一页（400 条），不落盘：黑板本身是只追加日志，服务端才是真源。
 */
import type { BoardEntry } from "@contract/domains/board";

export interface BoardCacheEntry {
  entries: BoardEntry[];
  head: number;
}

const MAX_BOARD = 400;
/* v2：老缓存里可能存着 U+FFFD 乱码条目，换前缀把它们一次性作废。 */
const STORAGE_PREFIX = "piforge.collab.board.v2.";
const REPLACEMENT_CHAR = "\uFFFD";
const cache = new Map<string, BoardCacheEntry>();

/**
 * 缓存里只留读得懂的条目。
 *
 * 面板是增量拉取（since = 缓存里的 head），游标之前的条目**永远不会**再取一次 ——
 * 所以一条写坏的记录会跟着 localStorage 一直显示下去，磁盘修好了、进程重启了都没用。
 * 直接丢掉：它的正文本来就已经不可恢复。
 */
function readable(entry: BoardEntry): boolean {
  return typeof entry?.text === "string" && !entry.text.includes(REPLACEMENT_CHAR);
}

function sanitize(entries: readonly BoardEntry[]): BoardEntry[] {
  return entries.filter(readable).slice(-MAX_BOARD);
}

function storage(): Storage | null {
  try {
    if (typeof window === "undefined") return null;
    return window.localStorage;
  } catch {
    /* 隐私模式 / 被禁用：缓存退化成内存，不影响功能。 */
    return null;
  }
}

export function readBoardCache(sessionId: string): BoardCacheEntry | null {
  const hit = cache.get(sessionId);
  if (hit) return hit;
  /* 冷刷新（整页重载）也要能立刻出画面：内存没了就从 localStorage 捞一次。 */
  const raw = storage()?.getItem(STORAGE_PREFIX + sessionId);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<BoardCacheEntry>;
    if (!Array.isArray(parsed.entries)) return null;
    const entry: BoardCacheEntry = {
      entries: sanitize(parsed.entries as BoardEntry[]),
      head: typeof parsed.head === "number" ? parsed.head : 0,
    };
    cache.set(sessionId, entry);
    return entry;
  } catch {
    return null;
  }
}

export function writeBoardCache(sessionId: string, entries: readonly BoardEntry[], head: number): void {
  const entry: BoardCacheEntry = { entries: sanitize(entries), head };
  cache.set(sessionId, entry);
  try {
    storage()?.setItem(STORAGE_PREFIX + sessionId, JSON.stringify(entry));
  } catch {
    /* 配额满：内存缓存仍然有效，静默降级。 */
  }
}

export function clearBoardCache(): void {
  cache.clear();
  const store = storage();
  if (!store) return;
  try {
    const keys: string[] = [];
    for (let index = 0; index < store.length; index += 1) {
      const key = store.key(index);
      /* 连上一版前缀一起清：旧键不认新的 STORAGE_PREFIX，不清就永远是垃圾。 */
      if (key?.startsWith(STORAGE_PREFIX) || key?.startsWith("piforge.collab.board.")) keys.push(key);
    }
    for (const key of keys) store.removeItem(key);
  } catch {
    /* 读不到 key 列表也不算错 */
  }
}
