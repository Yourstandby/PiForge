"use client";

/**
 * 协作工作台的数据层。
 *
 * 三份真源，各自用最便宜的方式拿：
 *   - 子 Agent / 舰队 Agent：共享 SSE 快照（lib/collab/live-store，引用计数 + 本地缓存），
 *     切栏/重挂载不会重连，也不会白屏等握手；
 *   - 黑板：模块级页缓存先出画面，再按 head 游标增量拉；
 *   - 1 秒"现在"：只在真有运行中的 Agent 时才跳，窗口隐藏时不叫醒渲染进程。
 *
 * 打开面板的成本压到：一次同步读缓存 + 一次异步小请求。预热与探活都挪到首帧空闲之后。
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { BoardEntry, BoardKind } from "@contract/domains/board";
import { buildView } from "@/lib/collab/model";
import { readBoardCache, writeBoardCache } from "@/lib/collab/board-cache";
import {
  EMPTY_FLEET,
  EMPTY_SUBAGENTS,
  agentsFeed,
  boardFeed,
  fleetFeed,
  subagentsFeed,
} from "@/lib/collab/live-store";
import {
  dispatchBoardEntry,
  probeSessionRunning,
  warmSession,
  type DispatchMode,
} from "@/lib/collab/dispatch";
import {
  sessionTitleSnapshot,
  sessionTitlesVersion,
  subscribeSessionTitles,
} from "@/lib/session-titles";

/** 黑板是只追加日志；面板只留最近 400 条，再往前的靠翻页找回来。 */
const MAX_BOARD = 400;
/** 暂停实时时的空订阅：hooks 不能条件调用，用稳定的空实现代替。 */
const NO_SUBSCRIBE = () => () => {};

export interface DispatchState {
  state: "idle" | "sending" | "sent" | "error";
  mode?: DispatchMode;
  message?: string;
}

export interface CollabWorkspaceData {
  view: ReturnType<typeof buildView>;
  board: BoardEntry[];
  now: number;
  error: string | null;
  /**
   * 人往黑板写一条：POST /api/board，返回的 entry 立刻并进本地页。
   *
   * dispatch=true 时写板成功后在后台唤醒主 Agent（写板本身不等待）。
   * 机器记录（grant / 归队 之类）不派发，避免自己把自己叫醒。
   */
  post: (
    text: string,
    kind: BoardKind,
    refs?: string[],
    options?: { dispatch?: boolean },
  ) => Promise<{ entry: BoardEntry | undefined }>;
  /** 唤醒进度：写板即返回，派发在后台跑，状态从这里读。 */
  dispatchState: DispatchState;
  /** Host 里这个会话有没有活进程（探活）。 */
  agentRunning: boolean;
}

export function useCollabWorkspace(sessionId: string, paused = false): CollabWorkspaceData {
  const subagents =
    useSyncExternalStore(subagentsFeed.subscribe, subagentsFeed.getSnapshot, () => null) ?? EMPTY_SUBAGENTS;
  const fleet = useSyncExternalStore(fleetFeed.subscribe, fleetFeed.getSnapshot, () => null) ?? EMPTY_FLEET;
  const [board, setBoard] = useState<BoardEntry[]>(() => readBoardCache(sessionId)?.entries ?? []);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [dispatchState, setDispatchState] = useState<DispatchState>({ state: "idle" });
  const [agentRunning, setAgentRunning] = useState(false);
  const titlesVersion = useSyncExternalStore(subscribeSessionTitles, sessionTitlesVersion, () => 0);
  const headRef = useRef(readBoardCache(sessionId)?.head ?? 0);
  const boardRef = useRef<BoardEntry[]>(board);
  const feed = useMemo(() => boardFeed(sessionId), [sessionId]);
  /* 黑板推送：Host 一写文件，几十毫秒内到面板；暂停时不订阅。 */
  const frame = useSyncExternalStore(
    paused ? NO_SUBSCRIBE : feed.subscribe,
    feed.getSnapshot,
    () => null,
  );

  const sessionTitle = useMemo(() => {
    // titlesVersion 是订阅信号：缓存变了它就变，用它当 memo 的钥匙。
    void titlesVersion;
    return sessionTitleSnapshot()[sessionId];
  }, [sessionId, titlesVersion]);

  /** 黑板：先用缓存出画面，再按 head 增量拉，seq 去重。 */
  useEffect(() => {
    const cached = readBoardCache(sessionId);
    headRef.current = cached?.head ?? 0;
    boardRef.current = cached?.entries ?? [];
    setBoard(boardRef.current);
    setError(null);
    let cancelled = false;

    const load = async () => {
      try {
        const query = new URLSearchParams({ sessionId, limit: "100" });
        if (headRef.current > 0) query.set("since", String(headRef.current));
        const response = await fetch("/api/board?" + query.toString(), { cache: "no-store" });
        const data = (await response.json()) as {
          head?: number;
          entries?: BoardEntry[];
          error?: string;
        };
        if (!response.ok || data.error) throw new Error(data.error ?? "HTTP " + response.status);
        if (cancelled) return;
        if (typeof data.head === "number") headRef.current = data.head;
        const incoming = data.entries ?? [];
        if (incoming.length > 0) {
          const seen = new Set(boardRef.current.map((entry) => entry.seq));
          const merged = boardRef.current
            .concat(incoming.filter((entry) => !seen.has(entry.seq)))
            .slice(-MAX_BOARD);
          boardRef.current = merged;
          setBoard(merged);
          writeBoardCache(sessionId, merged, headRef.current);
        }
      } catch (cause) {
        if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
      }
    };

    void load();
    return () => {
      cancelled = true;
    };
  }, [sessionId, paused]);

  /** 增量帧进本地页：按 seq 去重 + 排序，再回写缓存游标。 */
  useEffect(() => {
    if (!frame) return;
    if (frame.head > 0) headRef.current = Math.max(headRef.current, frame.head);
    const seen = new Set(boardRef.current.map((entry) => entry.seq));
    const incoming = frame.entries.filter((entry) => !seen.has(entry.seq));
    if (incoming.length === 0) return;
    const merged = boardRef.current
      .concat(incoming)
      .sort((left, right) => left.seq - right.seq)
      .slice(-MAX_BOARD);
    boardRef.current = merged;
    setBoard(merged);
    writeBoardCache(sessionId, merged, headRef.current);
  }, [frame, sessionId]);

  /**
   * 主 Agent 在不在跑，优先听 Host 的推送（agents 主题）：会话 start/stop 各推一次，
   * 一条流覆盖所有会话，前端零轮询。推送还没到时才用兜底探活。
   */
  const agentsFrame = useSyncExternalStore(agentsFeed.subscribe, agentsFeed.getSnapshot, () => null);
  const pushedRunning = agentsFrame ? agentsFrame.sessions.includes(sessionId) : null;
  useEffect(() => {
    if (pushedRunning !== null) setAgentRunning(pushedRunning);
  }, [pushedRunning]);

  /**
   * 兜底探活：只在两个事件时刻各发一次 —— 面板挂载（首帧后）与窗口重新可见/聚焦。
   * 冷会话顺带预热（同一会话的 ensure 在 dispatch.ts 里并发去重）。
   */
  useEffect(() => {
    let cancelled = false;
    if (paused) {
      setAgentRunning(false);
      return;
    }
    const refresh = () => {
      if (cancelled || (typeof document !== "undefined" && document.hidden)) return;
      void probeSessionRunning(sessionId).then((running) => {
        if (cancelled) return;
        setAgentRunning(running);
        if (!running) void warmSession(sessionId);
      });
    };
    const frameHandle = requestAnimationFrame(() => setTimeout(refresh, 0));
    const onVisible = () => {
      if (typeof document !== "undefined" && !document.hidden) refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      cancelled = true;
      cancelAnimationFrame(frameHandle);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [sessionId, paused]);

  /** 只有真有运行中的 Agent 才需要秒表；空闲时一个定时器都不留。 */
  const running = useMemo(
    () =>
      subagents.some((agent) => agent.status === "running") ||
      fleet.some((agent) => agent.status === "running" || agent.status === "starting"),
    [subagents, fleet],
  );
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      setNow(Date.now());
    }, 1_000);
    return () => clearInterval(timer);
  }, [running]);

  const post = useCallback(
    async (text: string, kind: BoardKind, refs?: string[], options?: { dispatch?: boolean }) => {
      const response = await fetch("/api/board", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId, text, kind, ...(refs ? { refs } : {}) }),
      });
      const data = (await response.json().catch(() => ({}))) as {
        entry?: BoardEntry;
        error?: string;
      };
      if (!response.ok || data.error) throw new Error(data.error ?? "HTTP " + response.status);
      const entry = data.entry;
      if (entry) {
        const merged = boardRef.current.some((row) => row.seq === entry.seq)
          ? boardRef.current
          : boardRef.current.concat([entry]).slice(-MAX_BOARD);
        boardRef.current = merged;
        setBoard(merged);
        writeBoardCache(sessionId, merged, Math.max(headRef.current, entry.seq));
      }
      /* 写板之后才唤醒：后台派发，写板立即返回，UI 不会停在「发送中」。 */
      if (options?.dispatch && entry) {
        setDispatchState({ state: "sending" });
        void dispatchBoardEntry(sessionId, entry)
          .then((mode) => {
            setDispatchState({ state: "sent", mode });
            setAgentRunning(true);
          })
          .catch((cause: unknown) => {
            setDispatchState({
              state: "error",
              message: cause instanceof Error ? cause.message : String(cause),
            });
          });
      }
      return { entry };
    },
    [sessionId],
  );

  const view = useMemo(
    () =>
      buildView({
        sessionId,
        ...(sessionTitle ? { sessionTitle } : {}),
        subagents,
        fleet,
        board,
        team: true,
      }),
    [sessionId, sessionTitle, subagents, fleet, board],
  );

  return { view, board, now, error, post, dispatchState, agentRunning };
}
