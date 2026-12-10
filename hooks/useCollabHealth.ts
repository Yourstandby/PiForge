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
  absent: string[];
  heartbeatAt: number | null;
  heartbeatAgeMs: number | null;
  guardEnabled: boolean;
  /** worker id / "*" → 当前态。 */
  crew: Record<string, CrewStateView>;
}

const POLL_MS = 20_000;

export function useCollabHealth(cwd: string | null): {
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
        const response = await fetch("/api/collab/health?cwd=" + encodeURIComponent(target));
        const data = (await response.json().catch(() => ({}))) as CollabHealth & { error?: string };
        if (cancelled) return;
        if (!response.ok || data.error) throw new Error(data.error ?? "HTTP " + response.status);
        setHealth(data);
        setError(null);
      } catch (cause) {
        if (cancelled) return;
        /* 失败不清空：一次抖动不该让横幅忽隐忽现，人分不清「没锁」还是「没问到」。 */
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    };
    void load();
    const timer = setInterval(() => void load(), POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [cwd, tick]);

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
