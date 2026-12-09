"use client";

/**
 * 协作面板底栏的计量：和单 Agent 的 UsageStrip 同一本账。
 *
 * 两个数据源：
 *   1. agents 推送帧的 usage（免费、实时，给费用/token/工具次数兜底）；
 *   2. 一次 get_state（Host 的 sessionStats + contextBudget + 当前 provider），
 *      上下文占比、缓存命中、上游额度只有它有。
 *
 * 为什么不复用 useAgentSession：那会把整条会话 SSE 与注册表一起拉起来，只为三行数字。
 * 但也不能每次渲染都问：get_state 会重置 Host 的空闲计时 —— 只在挂载与「一轮结束」各取一次。
 */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { agentsFeed } from "@/lib/collab/live-store";
import { readAgentState } from "@/lib/collab/dispatch";
import { stripMeters, type StripMeters } from "@/lib/collab/session-meters";
import type { SessionStats } from "@/hooks/agent-session/session-stats";
import type { ContextBudget } from "@/lib/pi-types";

export function useSessionMeters(
  sessionId: string | null,
  /** 主 Agent 此刻在不在跑：用它的 true→false 边沿当作「这一轮结束」去对账。 */
  running = false,
): { meters: StripMeters; providerId: string | null } {
  const frame = useSyncExternalStore(agentsFeed.subscribe, agentsFeed.getSnapshot, () => null);
  const [state, setState] = useState<{
    stats: SessionStats | null;
    budget: ContextBudget | null;
    providerId: string | null;
  } | null>(null);
  const loadedFor = useRef<string | null>(null);
  const wasRunning = useRef(false);

  useEffect(() => {
    if (!sessionId) return;
    const first = loadedFor.current !== sessionId;
    const turnEnded = wasRunning.current && !running;
    wasRunning.current = running;
    if (!first && !turnEnded) return;
    loadedFor.current = sessionId;
    let cancelled = false;
    void readAgentState(sessionId)
      .then((value) => {
        if (!cancelled && value) setState(value);
      })
      /* 取不到就用推送帧的 usage 兜底：少几格数字，好过整条消失。 */
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [sessionId, running]);

  const usage = useMemo(
    () => frame?.usage.find((item) => item.sessionId === sessionId) ?? null,
    [frame, sessionId],
  );
  const meters = useMemo(
    () => stripMeters({ stats: state?.stats ?? null, budget: state?.budget ?? null, usage }),
    [state, usage],
  );
  return { meters, providerId: state?.providerId ?? null };
}
