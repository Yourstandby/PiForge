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
import type { SubagentPoolBudget, SubagentView } from "@contract/domains/subagents";
import type { SessionActivityView, SessionUsageView } from "@contract/domains/session-activity";

export interface LiveFeed<T> {
  getSnapshot: () => T | null;
  subscribe: (listener: () => void) => () => void;
}

const CLOSE_GRACE_MS = 5_000;
/** 重连退避：断在启动瞬间（host 还没起来）时别 1s 打一次。 */
const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 30_000;

export function createLiveFeed<T>(
  url: string,
  parse: (value: unknown) => T | null,
  /**
   * 补一帧用的普通 GET（同一个数据的快照端点）。
   *
   * 为什么必须有：SSE 只在 Host **推** 的时候才给帧，订阅那一刻不补。所以页面刚打开、
   * 或断流重连的那段时间里，快照一直是 null（或上一次的旧值）—— 面板于是显示
   * 「1 个在跑」「Director Working」，而那一轮早就结束了。这话 Host 侧其实早就说过
   * （agent.keepAlive 回传 streamSeq/lastDeliveredSeq，注释写着"客户端拿它对账"），
   * 只是客户端一直没兑现。这里就是兑现：握手成功补一次、重连成功再补一次。
   */
  load?: () => Promise<T | null>,
  /**
   * 补帧与推送帧合并。缺省是「后到的整帧覆盖」——但对 agents 这类多字段帧不能这么干：
   * 快照端点只给 sessions，直接覆盖会把已经收到的那一帧 activity/usage 抹成空，
   * 计费条与工具行跟着一起消失。
   */
  merge?: (previous: T | null, next: T) => T,
  /**
   * 补帧专用合并（缺省回落 merge）。
   *
   * 补帧和推送的"空字段"含义相反：推送的 activity 空着 = 真的没人跑了；补帧的
   * activity 空着 = 这个端点压根没给。两者的策略不能共用一套。
   */
  mergeSnapshot?: (previous: T | null, next: T) => T,
): LiveFeed<T> {
  let snapshot: T | null = null;
  const listeners = new Set<() => void>();
  let source: EventSource | null = null;
  let closeTimer: ReturnType<typeof setTimeout> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryDelay = RETRY_MIN_MS;

  const emit = () => {
    for (const listener of listeners) listener();
  };

  /**
   * 收纳一帧。
   *
   * @param fromSnapshot 这一帧来自补帧端点（而不是 Host 的推送）。
   *
   * 区分它是因为合并方向是反的：
   *   - **推送帧是权威整帧**，必须整帧替换。以前推送也走 merge，于是 activity 空着
   *     时被"保留上一帧"，会话结束后前端永远显示「1 个在跑 / Director Working」，
   *     而 Host 侧早就空了 —— 实测 curl /api/agents/events 是 activity: []；
   *   - **补帧是残缺帧**（快照端点只给 sessions），空字段才需要保留上一帧，
   *     否则已经收到的工具行与用量会被抹空。
   */
  const absorb = (parsed: T | null, fromSnapshot = false) => {
    if (parsed === null) return;
    const strategy = fromSnapshot ? (mergeSnapshot ?? merge) : merge;
    snapshot = strategy ? strategy(snapshot, parsed) : parsed;
    emit();
  };

  const hydrate = () => {
    if (!load) return;
    void load()
      .then((value) => absorb(value, true))
      .catch(() => undefined);
  };

  const open = () => {
    if (source || typeof window === "undefined" || typeof EventSource === "undefined") return;
    const next = new EventSource(url);
    next.onopen = () => {
      retryDelay = RETRY_MIN_MS;
      /* 握手成功 = 之前错过的推送都补不回来了，用快照端点对一次账。 */
      hydrate();
    };
    next.onmessage = (event) => {
      try {
        absorb(parse(JSON.parse(event.data) as unknown));
      } catch {
        /* 坏帧忽略：下一帧就是完整快照 */
      }
    };
    /**
     * EventSource 只在「连接被断开」时自动重连；收到非 2xx、或服务端把流关掉之后
     * 它会进入 CLOSED 并且**不再重试**。此时 source 仍非 null，open() 的早退判断
     * 就让它永远回不来 —— 面板从那刻起不再更新，页面刷新才恢复。所以这里必须
     * 自己关掉、清空、退避重连。
     */
    next.onerror = () => {
      next.close();
      if (source === next) source = null;
      if (listeners.size === 0 || retryTimer) return;
      const delay = retryDelay;
      retryDelay = Math.min(retryDelay * 2, RETRY_MAX_MS);
      retryTimer = setTimeout(() => {
        retryTimer = null;
        open();
      }, delay);
    };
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
      /* 首次挂载也补一帧：不指望 Host 刚好在这时推。 */
      hydrate();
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

async function getJson(url: string): Promise<unknown> {
  const response = await fetch(url, { cache: "no-store" });
  if (!response.ok) return null;
  return response.json().catch(() => null);
}

/** 快照端点与推送帧的形状不一定一样（一个直接是数组，一个包在 {agents} 里）：两种都认。 */
function listOf<T>(value: unknown, key: string): T[] | null {
  if (Array.isArray(value)) return value as T[];
  const data = value as Record<string, unknown> | null;
  const inner = data?.[key];
  return Array.isArray(inner) ? (inner as T[]) : null;
}

export interface SubagentsFeedSnapshot {
  agents: SubagentView[];
  pools: Record<string, SubagentPoolBudget>;
}

export function subagentsSnapshotOf(value: unknown): SubagentsFeedSnapshot | null {
  const data = value as { agents?: SubagentView[]; pools?: Record<string, SubagentPoolBudget> } | null;
  if (!Array.isArray(data?.agents)) return null;
  return { agents: data.agents, pools: data.pools ?? {} };
}

export const subagentsFeed = createLiveFeed<SubagentsFeedSnapshot>("/api/subagents/events", (value) => {
  const data = value as { type?: string } | null;
  return data?.type === "subagents" ? subagentsSnapshotOf(value) : null;
}, async () => subagentsSnapshotOf(await getJson("/api/subagents")));

export const fleetFeed = createLiveFeed<HerdrAgentView[]>("/api/fleet/events", (value) => {
  const data = value as { type?: string; agents?: HerdrAgentView[] } | null;
  return data?.type === "fleet" && Array.isArray(data.agents) ? data.agents : null;
}, async () => listOf<HerdrAgentView>(await getJson("/api/fleet"), "agents"));

/** 活会话集合：Host 在 start/stop 时推，面板据此判断主 Agent 在不在跑。 */
export interface AgentsFrame {
  sessions: string[];
  /** 主 Agent 的活动快照：老 Host 不推，缺省当空数组。 */
  activity: SessionActivityView[];
  /**
   * 整场/逐轮用量（从会话日志派生，重启后仍在）。
   * activity 只活在内存里，进程一重启历史消息的账就没了 —— 这份才是历史的来源。
   */
  usage: SessionUsageView[];
  /** 协作场账本快照（按 parentSessionId）：场预算用它保持实时，不用等子 Agent 事件。 */
  pools?: Record<string, SubagentPoolBudget>;
}

/** 快照端点只给 sessions，activity 缺省保留上一帧（见 createLiveFeed 的 merge）。 */
async function loadAgentsFrame(): Promise<AgentsFrame | null> {
  const data = await getJson("/api/agents");
  const sessions = listOf<string>(data, "sessions");
  if (!sessions) return null;
  return { sessions, activity: [], usage: [], pools: {} };
}

export function parseAgentsFrame(value: unknown): AgentsFrame | null {
  const data = value as {
    type?: string;
    sessions?: string[];
    activity?: SessionActivityView[];
    usage?: SessionUsageView[];
    pools?: Record<string, SubagentPoolBudget>;
  } | null;
  if (data?.type !== "agents" || !Array.isArray(data.sessions)) return null;
  return {
    sessions: data.sessions,
    activity: Array.isArray(data.activity) ? data.activity : [],
    usage: Array.isArray(data.usage) ? data.usage : [],
    pools: data.pools ?? {},
  };
}

/**
 * 推送帧：activity 是权威的 —— 空数组就是"没人跑了"，必须清空（否则面板永远
 * 显示「1 个在跑」）。usage 相反：它是累计账，空只可能是"这一帧没带"（订阅首帧
 * 与心跳帧都带 usage: []），清掉就等于计费条变空。pools 同 usage 口径。
 */
export function mergeAgentsPush(previous: AgentsFrame | null, next: AgentsFrame): AgentsFrame {
  return {
    sessions: next.sessions,
    activity: next.activity,
    usage: next.usage.length > 0 ? next.usage : (previous?.usage ?? []),
    pools: next.pools && Object.keys(next.pools).length > 0 ? next.pools : (previous?.pools ?? {}),
  };
}

/**
 * 补帧：快照端点只给 sessions，activity/usage 都是"没给"而不是"没有"，
 * 空字段一律保留上一帧。
 */
export function mergeAgentsLoad(previous: AgentsFrame | null, next: AgentsFrame): AgentsFrame {
  return {
    sessions: next.sessions,
    activity: next.activity.length > 0 ? next.activity : (previous?.activity ?? []),
    usage: next.usage.length > 0 ? next.usage : (previous?.usage ?? []),
    pools: next.pools && Object.keys(next.pools).length > 0 ? next.pools : (previous?.pools ?? {}),
  };
}

export const agentsFeed = createLiveFeed<AgentsFrame>(
  "/api/agents/events",
  parseAgentsFrame,
  loadAgentsFrame,
  mergeAgentsPush,
  mergeAgentsLoad,
);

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
