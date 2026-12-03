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
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { DEFAULT_AGENT_RUNTIME, isAgentRuntimeId, type AgentRuntimeId } from "../lib/agent-runtimes.ts";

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

/**
 * 设置页那个全局默认值（desktop-settings 的 `agentRuntime`）。
 *
 * 模块级缓存：一个窗口里只问一次 Host，切标签不重复打 RPC；读失败就保持
 * "pi"，不把网络抖动变成"底座悄悄变了"。
 */
let cachedDefault: AgentRuntimeId | null = null;

export function getCachedDefaultAgentRuntime(): AgentRuntimeId {
  return cachedDefault ?? DEFAULT_AGENT_RUNTIME;
}

export async function loadDefaultAgentRuntime(
  deps: { fetchImpl?: typeof fetch } = {},
): Promise<AgentRuntimeId> {
  if (cachedDefault) return cachedDefault;
  const fetchImpl = deps.fetchImpl ?? fetch;
  try {
    const response = await fetchImpl("/api/runtimes");
    if (!response.ok) return getCachedDefaultAgentRuntime();
    const payload = (await response.json()) as { selected?: unknown };
    if (isAgentRuntimeId(payload.selected)) cachedDefault = payload.selected;
  } catch {
    // 离线 / Host 未就绪：保持默认。
  }
  return getCachedDefaultAgentRuntime();
}

export function resetDefaultAgentRuntimeCache(): void {
  cachedDefault = null;
}

/**
 * 设置页刚改完就生效：把新值塞进缓存并通知订阅者，下一次发送立刻读到它。
 * 没有这一步，用户改完设置得刷新页面，而缓存是模块级的 —— 刷新前一直是旧值。
 */
export function setCachedDefaultAgentRuntime(runtime: AgentRuntimeId): void {
  if (cachedDefault === runtime) return;
  cachedDefault = runtime;
  emit();
}

/**
 * 发送前的最终裁决：标签显式选过就听标签，否则等全局默认真正加载完。
 *
 * 渲染期不能定死：`/api/runtimes` 是异步的，首屏拿到之前
 * `useDefaultAgentRuntime` 只能给 "pi"，新会话的第一条消息就会建到 pi 底座上，
 * 之后再切 rpi 只能另开会话。发送是不可撤销的决策点，所以在这里再问一次。
 */
export async function resolveAgentRuntimeForSend(
  tabKey: string | null | undefined,
  deps: { fetchImpl?: typeof fetch } = {},
): Promise<AgentRuntimeId> {
  const explicit = tabKey ? state.get(tabKey) : undefined;
  if (explicit) return explicit;
  return loadDefaultAgentRuntime(deps);
}

/** 设置页的默认值 → React 状态。 */
export function useDefaultAgentRuntime(): AgentRuntimeId {
  const [defaultRuntime, setDefaultRuntime] = useState<AgentRuntimeId>(getCachedDefaultAgentRuntime);
  useEffect(() => {
    let cancelled = false;
    void loadDefaultAgentRuntime().then((runtime) => {
      if (!cancelled) setDefaultRuntime(runtime);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  return defaultRuntime;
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
