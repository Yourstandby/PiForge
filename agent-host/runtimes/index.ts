/**
 * 底座注册表：pi 永远可用（它就是进程内的 SDK），rpi 要看二进制在不在。
 *
 * 这里**不切换行为**：真正把会话交给 rpi 的那一步要等 rpc-manager 接上接口层，
 * 当前版本只负责「选谁」与「谁可选」。宁可先交付一个诚实的注册表，也不要
 * 半接的运行时让会话在某些路径上悄悄走错底座。
 */
import {
  AGENT_RUNTIME_IDS,
  DEFAULT_AGENT_RUNTIME,
  isAgentRuntimeId,
  type AgentRuntimeId,
  type AgentRuntimeStatus,
} from "../../lib/agent-runtimes.ts";
import { probeRpiRuntime, type ProbeRpiOptions } from "./availability.ts";

export { RpiClient, RpiClientError } from "./rpi-client.ts";
export * from "./rpi-protocol.ts";

/** 设置里那个字段 → 合法 id；非法/缺失一律回落默认。 */
export function resolveAgentRuntimeId(raw: unknown): AgentRuntimeId {
  return isAgentRuntimeId(raw) ? raw : DEFAULT_AGENT_RUNTIME;
}

/** pi 走进程内 SDK，没有独立二进制，版本跟随桌面自身（/api/settings 里有）。 */
export function piRuntimeStatus(): AgentRuntimeStatus {
  return { id: "pi", available: true, version: null, binaryPath: null };
}

export interface ListRuntimesOptions extends ProbeRpiOptions {
  /** 已选中的底座，回传给 UI 便于标注；不影响可用性判定。 */
  selected?: AgentRuntimeId;
}

export async function listAgentRuntimeStatuses(
  options: ListRuntimesOptions = {},
): Promise<AgentRuntimeStatus[]> {
  const rpi = await probeRpiRuntime(options);
  // 顺序固定成 AGENT_RUNTIME_IDS，UI 不用再排一遍。
  return AGENT_RUNTIME_IDS.map((id) => (id === "pi" ? piRuntimeStatus() : rpi));
}
