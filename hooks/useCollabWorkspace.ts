"use client";

/**
 * 协作工作台的数据层。
 *
 * 三份真源，各自用最便宜的方式拿：
 *   - 子 Agent / 舰队 Agent：Host 的 SSE 广播（与 Agent rail 同一条通道，不新增轮询）；
 *   - 黑板：3 秒轮询 `/api/board`，用 head seq 当游标只取增量（不是页码）；
 *   - 1 秒"现在"：只在真有运行中的 Agent 时才跳，窗口隐藏时不叫醒渲染进程。
 *
 * 面板本身不再算状态：所有派生都在 lib/collab/model.ts 里做一次。
 */
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { BoardEntry, BoardKind } from "@contract/domains/board";
import type { HerdrAgentView } from "@contract/domains/herdr";
import type { SubagentView } from "@contract/domains/subagents";
import { buildView } from "@/lib/collab/model";
import { dispatchBoardEntry, probeSessionRunning, warmSession, type DispatchMode } from "@/lib/collab/dispatch";
import {
  sessionTitleSnapshot,
  sessionTitlesVersion,
  subscribeSessionTitles,
} from "@/lib/session-titles";

const POLL_MS = 3_000;
/** 黑板是只追加日志；面板只留最近 400 条，再往前的靠翻页找回来。 */
const MAX_BOARD = 400;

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
   * dispatch=true 时写板成功后再唤醒主 Agent（返回它用了 prompt 还是 follow_up）；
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
  /** Host 里这个会话有没有活进程（5s 探活）。 */
  agentRunning: boolean;
}

export function useCollabWorkspace(sessionId: string, paused = false): CollabWorkspaceData {
  const [subagents, setSubagents] = useState<SubagentView[]>([]);
  const [fleet, setFleet] = useState<HerdrAgentView[]>([]);
  const [board, setBoard] = useState<BoardEntry[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [dispatchState, setDispatchState] = useState<DispatchState>({ state: "idle" });
  const [agentRunning, setAgentRunning] = useState(false);
  const titlesVersion = useSyncExternalStore(subscribeSessionTitles, sessionTitlesVersion, () => 0);

  const sessionTitle = useMemo(() => {
    // titlesVersion 是订阅信号：缓存变了它就变，用它当 memo 的钥匙。
    void titlesVersion;
    return sessionTitleSnapshot()[sessionId];
  }, [sessionId, titlesVersion]);

  /** 子 Agent：只吃推送，不额外发请求。 */
  useEffect(() => {
    setSubagents([]);
    const source = new EventSource("/api/subagents/events");
    source.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data) as { type?: string; agents?: SubagentView[] };
        if (data.type !== "subagents" || !data.agents) return;
        setSubagents(data.agents);
        setError(null);
      } catch {
        /* 坏帧忽略：下一帧就是完整快照 */
      }
    };
    source.onerror = () => setError("channel");
    return () => source.close();
  }, []);

  /** 舰队 Agent：与 Agent rail 共用一个广播。 */
  useEffect(() => {
    setFleet([]);
    const source = new EventSource("/api/fleet/events");
    source.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data) as { type?: string; agents?: HerdrAgentView[] };
        if (data.type !== "fleet" || !data.agents) return;
        setFleet(data.agents);
      } catch {
        /* 同上 */
      }
    };
    return () => source.close();
  }, []);

  /** 黑板：首屏取最近一页，之后按 head 增量拉，seq 去重。 */
  useEffect(() => {
    setBoard([]);
    setError(null);
    let cancelled = false;
    let head = 0;
    const load = async () => {
      try {
        const query = new URLSearchParams({ sessionId, limit: "100" });
        if (head > 0) query.set("since", String(head));
        const response = await fetch(`/api/board?${query.toString()}`, { cache: "no-store" });
        const data = (await response.json()) as {
          head?: number;
          entries?: BoardEntry[];
          error?: string;
        };
        if (!response.ok || data.error) throw new Error(data.error ?? `HTTP ${response.status}`);
        if (cancelled) return;
        if (typeof data.head === "number") head = data.head;
        const incoming = data.entries ?? [];
        if (incoming.length > 0) {
          setBoard((previous) => {
            const seen = new Set(previous.map((entry) => entry.seq));
            const merged = previous.concat(incoming.filter((entry) => !seen.has(entry.seq)));
            return merged.length > MAX_BOARD ? merged.slice(-MAX_BOARD) : merged;
          });
        }
      } catch (cause) {
        if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
      }
    };
    void load();
    const timer = paused
      ? null
      : setInterval(() => {
          if (typeof document !== "undefined" && document.hidden) return;
          void load();
        }, POLL_MS);
    return () => {
      cancelled = true;
      if (timer) clearInterval(timer);
    };
  }, [sessionId, paused]);

  /** 探活：会话在 Host 里有没有活进程。冷会话的 prompt 会触发几分钟 ensure，先如实显示。 */
  useEffect(() => {
    let cancelled = false;
    if (paused) {
      setAgentRunning(false);
      return;
    }
    const probe = () => {
      void probeSessionRunning(sessionId).then((running) => {
        if (!cancelled) setAgentRunning(running);
      });
    };
    /**
     * 预热放到首帧之后：打开面板必须是纯读取（读 jsonl 出界面），
     * 不能同步撞上 agent.ensure 的扩展加载。空闲时先探活，冷会话才真的预热。
     */
    const idle = (window as Window & {
      requestIdleCallback?: (cb: () => void, options?: { timeout: number }) => number;
    }).requestIdleCallback;
    const warmHandle = idle
      ? idle(() => {
          if (cancelled || document.hidden) return;
          void probeSessionRunning(sessionId).then((running) => {
            if (!cancelled && !running) void warmSession(sessionId);
          });
        }, { timeout: 1_500 })
      : setTimeout(() => {
          if (cancelled || document.hidden) return;
          void probeSessionRunning(sessionId).then((running) => {
            if (!cancelled && !running) void warmSession(sessionId);
          });
        }, 800);
    probe();
    const timer = setInterval(probe, 10_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
      if (typeof warmHandle === "number" && !idle) clearTimeout(warmHandle);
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
      if (!response.ok || data.error) throw new Error(data.error ?? `HTTP ${response.status}`);
      const entry = data.entry;
      if (entry) {
        setBoard((previous) =>
          previous.some((row) => row.seq === entry.seq)
            ? previous
            : previous.concat([entry]).slice(-MAX_BOARD),
        );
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
