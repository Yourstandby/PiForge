"use client";

/**
 * 协作面板的实时数据源：SSE 快照共享 + 本地缓存。
 *
 * 目标是把「切栏 / 重挂载」压到本地一次同步读取：
 *   - 同一 URL 在整个窗口里只开一条 EventSource（引用计数，最后一个订阅者走后再等
 *     5s 关闭 —— 切走再切回不会重连）；
 *   - 最后一帧快照留在模块里，重挂载时 useSyncExternalStore 立刻拿到，不用等握手。
 *
 * 首帧依旧不阻塞：EventSource 是异步的，第一次打开时快照为空，渲染照常进行。
 */
import type { BoardEntry } from "@contract/domains/board";
import type { HerdrAgentView } from "@contract/domains/herdr";
import type { SubagentView } from "@contract/domains/subagents";
import type { SessionActivityView } from "@contract/domains/session-activity";

export interface LiveFeed<T> {
  getSnapshot: () => T | null;
  subscribe: (listener: () => void) => () => void;
}

const CLOSE_GRACE_MS = 5_000;

export function createLiveFeed<T>(url: string, parse: (value: unknown) => T | null): LiveFeed<T> {
  let snapshot: T | null = null;
  const listeners = new Set<() => void>();
  let source: EventSource | null = null;
  let closeTimer: ReturnType<typeof setTimeout> | null = null;

  const emit = () => {
    for (const listener of listeners) listener();
  };

  const open = () => {
    if (source || typeof window === "undefined" || typeof EventSource === "undefined") return;
    const next = new EventSource(url);
    next.onmessage = (event) => {
      try {
        const parsed = parse(JSON.parse(event.data) as unknown);
        if (parsed === null) return;
        snapshot = parsed;
        emit();
      } catch {
        /* 坏帧忽略：下一帧就是完整快照 */
      }
    };
    /* 断流由 EventSource 自己重连；这里不额外发请求，也不清空快照。 */
    source = next;
  };

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      if (closeTimer) {
        clearTimeout(closeTimer);
        closeTimer = null;
      }
      open();
      return () => {
        listeners.delete(listener);
        if (listeners.size > 0 || closeTimer) return;
        closeTimer = setTimeout(() => {
          closeTimer = null;
          if (listeners.size > 0) return;
          source?.close();
          source = null;
        }, CLOSE_GRACE_MS);
      };
    },
  };
}

const EMPTY_SUBAGENTS: SubagentView[] = [];
const EMPTY_FLEET: HerdrAgentView[] = [];

export const subagentsFeed = createLiveFeed<SubagentView[]>("/api/subagents/events", (value) => {
  const data = value as { type?: string; agents?: SubagentView[] } | null;
  return data?.type === "subagents" && Array.isArray(data.agents) ? data.agents : null;
});

export const fleetFeed = createLiveFeed<HerdrAgentView[]>("/api/fleet/events", (value) => {
  const data = value as { type?: string; agents?: HerdrAgentView[] } | null;
  return data?.type === "fleet" && Array.isArray(data.agents) ? data.agents : null;
});

/** 活会话集合：Host 在 start/stop 时推，面板据此判断主 Agent 在不在跑。 */
export interface AgentsFrame {
  sessions: string[];
  /** 主 Agent 的活动快照：老 Host 不推，缺省当空数组。 */
  activity: SessionActivityView[];
}

export const agentsFeed = createLiveFeed<AgentsFrame>("/api/agents/events", (value) => {
  const data = value as { type?: string; sessions?: string[]; activity?: SessionActivityView[] } | null;
  if (data?.type !== "agents" || !Array.isArray(data.sessions)) return null;
  return {
    sessions: data.sessions,
    activity: Array.isArray(data.activity) ? data.activity : [],
  };
});

/** 黑板增量帧：head 是游标，entries 是自上次以来新增的那几条。 */
export interface BoardFrame {
  head: number;
  entries: BoardEntry[];
}

const boardFeeds = new Map<string, LiveFeed<BoardFrame>>();

/** 每个会话一条黑板推送流：同一个 URL 全窗口共享，快照保留到下次挂载。 */
export function boardFeed(sessionId: string): LiveFeed<BoardFrame> {
  const existing = boardFeeds.get(sessionId);
  if (existing) return existing;
  const feed = createLiveFeed<BoardFrame>(
    "/api/board/events?sessionId=" + encodeURIComponent(sessionId),
    (value) => {
      const data = value as { type?: string; head?: number; entries?: BoardEntry[] } | null;
      if (data?.type !== "board" || !Array.isArray(data.entries)) return null;
      return { head: typeof data.head === "number" ? data.head : 0, entries: data.entries };
    },
  );
  boardFeeds.set(sessionId, feed);
  return feed;
}

export { EMPTY_FLEET, EMPTY_SUBAGENTS };
