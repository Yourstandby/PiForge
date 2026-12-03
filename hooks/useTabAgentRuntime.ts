"use client";

/**
 * 每个标签跑在哪个底座上（pi / rpi）。
 *
 * 与 useAgentCollaboration 同一套路：模块级 Map + useSyncExternalStore，
 * 切标签各自保留、关标签即丢弃、不写 localStorage。区别是它多一个
 * **回退值**：设置页里选的是全局默认（desktop-settings 的 agentRuntime），
 * 标签没单独选过就跟随它，选过就以标签为准 —— 这样"改全局设置"仍然有意义，
 * 又不会把用户在某个标签上的选择冲掉。
 */
import { useCallback, useSyncExternalStore } from "react";
import { DEFAULT_AGENT_RUNTIME, type AgentRuntimeId } from "../lib/agent-runtimes.ts";

const state = new Map<string, AgentRuntimeId>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function getTabAgentRuntime(
  tabKey: string | null | undefined,
  fallback: AgentRuntimeId = DEFAULT_AGENT_RUNTIME,
): AgentRuntimeId {
  if (!tabKey) return fallback;
  return state.get(tabKey) ?? fallback;
}

export function setTabAgentRuntime(tabKey: string | null | undefined, runtime: AgentRuntimeId): void {
  if (!tabKey) return;
  if (state.get(tabKey) === runtime) return;
  state.set(tabKey, runtime);
  emit();
}

export function forgetTabAgentRuntime(tabKey: string): void {
  if (!state.delete(tabKey)) return;
  emit();
}

/** 测试/切工程时清空，避免上一个工作区里的标签选择漏进来。 */
export function resetTabAgentRuntimes(): void {
  if (state.size === 0) return;
  state.clear();
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useTabAgentRuntime(
  tabKey: string | null | undefined,
  fallback: AgentRuntimeId = DEFAULT_AGENT_RUNTIME,
): [AgentRuntimeId, (next: AgentRuntimeId) => void] {
  const runtime = useSyncExternalStore(
    subscribe,
    () => getTabAgentRuntime(tabKey, fallback),
    () => fallback,
  );
  const set = useCallback(
    (next: AgentRuntimeId) => {
      setTabAgentRuntime(tabKey, next);
    },
    [tabKey],
  );
  return [runtime, set];
}
