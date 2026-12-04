/**
 * 可选的 agent 底座（runtime）标识。
 *
 * 这一层只放**纯数据**：id、默认值、可用性快照的形状。进程级的实现
 * （起子进程、探版本、JSONL 桥）在 agent-host/runtimes/ 下 —— 因为它们要
 * 碰 node:child_process，而设置读写（lib/desktop-settings.ts）不该拖上这些。
 *
 * 为什么要这个字段：默认 pi（进程内 TS SDK，行为和引入开关之前完全一致）；
 * 选 rpi 意味着换成 Rust 底座，通过长驻子进程 `rpi --mode rpc` 通信。
 */

export type AgentRuntimeId = "pi" | "rpi";

export const AGENT_RUNTIME_IDS = ["pi", "rpi"] as const satisfies readonly AgentRuntimeId[];

/** 默认 pi：与引入这个开关之前的行为完全一致。 */
export const DEFAULT_AGENT_RUNTIME: AgentRuntimeId = "pi";

export function isAgentRuntimeId(value: unknown): value is AgentRuntimeId {
  return value === "pi" || value === "rpi";
}

/** 设置里那个字段 → 合法 id；非法/缺失一律回落默认。纯函数，前后端都能用。 */
export function resolveAgentRuntimeId(raw: unknown): AgentRuntimeId {
  return isAgentRuntimeId(raw) ? raw : DEFAULT_AGENT_RUNTIME;
}

/**
 * 基座能力：**这张表说的是「本仓库已经接通了什么」，不是上游有什么。**
 *
 * rpi 上游其实有 compact / set_thinking_level / set_active_tools / navigate，
 * 但 Host 的适配层只接了 prompt / abort / events / model —— 表里写"有"而实际
 * 跑不通，比写"没有"更坏：UI 会给用户一个点下去就报错的按钮。
 *
 * 约定：能力不足时 UI 降级（灰掉并说明原因），不是静默失败，也不是每处再写一遍
 * `runtime === "rpi"` 的特判。
 */
export type RuntimeFeature =
  | "prompt"
  | "abort"
  | "model"
  | "thinking"
  | "tools"
  | "compaction"
  | "branch"
  | "extensions"
  | "codemode";

/** 底座 → 已接通的能力。加新基座 = 加一行数据。 */
export const RUNTIME_FEATURES: Record<AgentRuntimeId, readonly RuntimeFeature[]> = {
  pi: [
    "prompt",
    "abort",
    "model",
    "thinking",
    "tools",
    "compaction",
    "branch",
    "extensions",
    "codemode",
  ],
  rpi: ["prompt", "abort", "model"],
};

export function runtimeFeatures(id: AgentRuntimeId): readonly RuntimeFeature[] {
  return RUNTIME_FEATURES[id] ?? [];
}

export function hasRuntimeFeature(id: AgentRuntimeId, feature: RuntimeFeature): boolean {
  return runtimeFeatures(id).includes(feature);
}

/** 某个底座当前的可用性快照（/api/runtimes 的返回单元）。 */
export interface AgentRuntimeStatus {
  id: AgentRuntimeId;
  available: boolean;
  /** 能读到的版本号；读不到就是 null，不编造。 */
  version: string | null;
  /** rpi 是外部二进制，给出绝对路径便于排障；pi 走进程内 SDK，为 null。 */
  binaryPath: string | null;
  /** 不可用原因，直接给设置页展示。 */
  unavailableReason?: string;
  /** 已接通的能力（见 RUNTIME_FEATURES）：UI 按它显示或降级。 */
  features: RuntimeFeature[];
  /**
   * rpi 的 RPC 协议自报兼容的 Pi 基线版本（上游 protocol.rs 的 PI_BASELINE）。
   * pi 底座没有这个字段 —— 它自己就是 Pi。
   */
  piBaseline?: string | null;
}

/**
 * 从会话 id 反推底座：rpi 会话的 id 由 Host 用 `rpi-<uuid>` 固定下来
 * （`--session-id`），所以前缀是可靠信号。认不出就返回 null（交给上层默认值）。
 */
export function inferAgentRuntimeFromSessionId(id: string | null | undefined): AgentRuntimeId | null {
  if (typeof id !== "string") return null;
  return id.startsWith("rpi-") ? "rpi" : null;
}

/** 换底座要重启：pi 跑在本进程内，rpi 是绑着会话的长驻子进程。 */
export function requiresHostRestart(current: AgentRuntimeId, next: AgentRuntimeId): boolean {
  return current !== next;
}
