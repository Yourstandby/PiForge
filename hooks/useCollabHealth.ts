"use client";

/**
 * 工作区健康（只读横幅 / 心跳 / worker 状态行）的客户端数据源。
 *
 * 为什么不复用 SSE：这三样都是**低频、非事件**的东西 —— 锁几分钟才变一次，
 * 心跳本来就是每 12 秒 touch 一次。挂到推送通道上只会让每帧快照都多背一个字段。
 * 20 秒拉一次够快也够便宜；设置面板改开关后手动 refresh 一次，不必等下一轮。
 */

import { useCallback, useEffect, useRef, useState } from "react";

export type CrewStateName =
  | "working"
  | "needs-decision"
  | "blocked"
  | "paused"
  | "done"
  | "failed"
  | "resolved"
  | "unknown";

export interface CrewStateView {
  state: CrewStateName;
  text: string;
  key: string | null;
  sinceLine: number;
  settled: boolean;
  /** paused 的期限已过：不要再显示「等待中」。 */
  expired: boolean;
}

export interface CollabHealth {
  readOnly: boolean;
  holder: { pid: number; at: number } | null;
  holderAlive: boolean;
  /** 真异常（该在却没有 / 读不出来 / 已过期）：药丸与说明卡只看这个。 */
  issues: string[];
  /** 还没启用的能力（没开过 loop / 还没派过活）：只进能力面板，不亮药丸。 */
  idle: string[];
  heartbeatAt: number | null;
  heartbeatAgeMs: number | null;
  guardEnabled: boolean;
  /** worker id / "*" → 当前态。 */
  crew: Record<string, CrewStateView>;
}

const POLL_MS = 20_000;

/**
 * crew 的内容指纹。
 *
 * 为什么需要它：每 20 秒拉一次就会 `setHealth(新对象)`，而右栏把 `crew[id]` 直接交给
 * `NodeCard` 的 memo —— 引用一变，整板卡片全重渲。状态行是低频数据，绝大多数轮次内容
 * 一个字都没变，那种情况下引用也不该变。
 */
function crewFingerprint(crew: CollabHealth["crew"]): string {
  return Object.keys(crew)
    .sort()
    .map((id) => {
      const state = crew[id]!;
      /* 指纹必须覆盖徽标与悬停文案用到的**每一个**字段：漏掉 key 的话，
         「等你拍板」的 key 变了但指纹相同，界面就一直显示旧 key。 */
      return [
        id,
        state.state,
        state.sinceLine,
        state.key ?? "",
        state.settled ? 1 : 0,
        state.expired ? 1 : 0,
        state.text,
      ].join("|");
    })
    .join("\n");
}

/** 内容没变就复用旧的 crew 对象；变了才换（换引用是给 memo 的信号，不是副产品）。 */
function withStableCrew(previous: CollabHealth, next: CollabHealth): CollabHealth {
  if (previous.crew === next.crew) return next;
  return crewFingerprint(previous.crew) === crewFingerprint(next.crew) ? { ...next, crew: previous.crew } : next;
}

/**
 * @param sessionId 当前会话 id。带上之后，同一个 Host 的另一个会话持锁就会真的报只读 ——
 *   只比 pid 时这几个会话会互相放行。不传就保持旧行为，旧调用点不会因此误报。
 */
export function useCollabHealth(
  cwd: string | null,
  sessionId?: string | null,
): {
  health: CollabHealth | null;
  error: string | null;
  refresh: () => void;
  setGuard: (enabled: boolean) => Promise<void>;
} {
  const [health, setHealth] = useState<CollabHealth | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const cwdRef = useRef(cwd);
  cwdRef.current = cwd;

  useEffect(() => {
    const target = cwdRef.current;
    if (!target) {
      setHealth(null);
      return;
    }
    let cancelled = false;
    const load = async () => {
      try {
        const query =
          "/api/collab/health?cwd=" +
          encodeURIComponent(target) +
          (sessionId ? "&sessionId=" + encodeURIComponent(sessionId) : "");
        const response = await fetch(query);
        const data = (await response.json().catch(() => ({}))) as CollabHealth & { error?: string };
        if (cancelled) return;
        if (!response.ok || data.error) throw new Error(data.error ?? "HTTP " + response.status);
        setHealth((previous) => (previous ? withStableCrew(previous, data) : data));
        setError(null);
      } catch (cause) {
        if (cancelled) return;
        /* 失败不清空：一次抖动不该让横幅忽隐忽现，人分不清「没锁」还是「没问到」。 */
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    };
    void load();
    const timer = setInterval(() => void load(), POLL_MS);
    /* 回到窗口就重拉一次：20 秒的轮询挡不住「刚派完活、切回来看到的还是旧状态」。
       loop 与派活都不在本 hook 的事件源里，靠这一个钩子把差距压到 0。 */
    const onFocus = () => void load();
    const onVisible = () => {
      if (document.visibilityState === "visible") void load();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      clearInterval(timer);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [cwd, tick, sessionId]);

  const refresh = useCallback(() => setTick((value) => value + 1), []);

  const setGuard = useCallback(async (enabled: boolean) => {
    const response = await fetch("/api/collab/guard", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled }),
    });
    const data = (await response.json().catch(() => ({}))) as { enabled?: boolean; error?: string };
    if (!response.ok || data.error) throw new Error(data.error ?? "HTTP " + response.status);
    setHealth((current) => (current ? { ...current, guardEnabled: data.enabled !== false } : current));
  }, []);

  return { health, error, refresh, setGuard };
}
