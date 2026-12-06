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
const cache = new Map<string, BoardCacheEntry>();

export function readBoardCache(sessionId: string): BoardCacheEntry | null {
  return cache.get(sessionId) ?? null;
}

export function writeBoardCache(sessionId: string, entries: readonly BoardEntry[], head: number): void {
  cache.set(sessionId, {
    entries: entries.length > MAX_BOARD ? entries.slice(-MAX_BOARD) : [...entries],
    head,
  });
}

export function clearBoardCache(): void {
  cache.clear();
}
