/**
 * 底座（runtime）接口：会话怎么建、怎么发话、事件从哪来。
 *
 * 刻意做得很窄，因为两边的真实形态差得太远：
 *   - pi 的会话是进程内的 `AgentSession`，prompt / 事件总线 / 扩展绑定 /
 *     缓存预热全在 `rpc-manager` 的 `AgentSessionWrapper` 里，谁都搬不动；
 *   - rpi 的会话是一条 JSONL 子进程，只有 "发命令、收帧"。
 *
 * 所以接口不假装两者同构，而是把差异写进 `capabilities`：
 * 调用方先看能力，再决定走哪条路；不支持就抛 `RuntimeCapabilityError`，
 * 而不是悄悄做一件看起来一样、语义不一样的事。
 */
import type { AgentRuntimeId } from "../../lib/agent-runtimes.ts";

export type RuntimeCapability = "sdk-session" | "prompt" | "abort" | "events" | "model";

/** 切模型的结果：上游可能把 provider 归一化过，以它回的为准。 */
export interface RuntimeModelSelection {
  provider: string | null;
  modelId: string;
}

/** 中性事件：rpi 原样透传上游帧，字段由上游定义。 */
export interface AgentRuntimeEvent {
  type: string;
  [key: string]: unknown;
}

export interface AgentRuntimeSession {
  readonly runtimeId: AgentRuntimeId;
  readonly sessionId: string;
  readonly capabilities: ReadonlySet<RuntimeCapability>;
  /**
   * pi 专有：原始 SDK 会话对象（调用方继续用它的扩展、工具、设置管理器）。
   * rpi 为 null —— 它没有进程内对象，别让调用方以为有一个。
   */
  readonly sdk: unknown;
  sendPrompt(text: string): Promise<void>;
  abort(): Promise<void>;
  /** 返回退订函数。 */
  onEvent(listener: (event: AgentRuntimeEvent) => void): () => void;
  /**
   * 可选：拉取已提交的消息。rpi 的 `session_entry_committed` 只带 entryId，
   * 正文要回来取；pi 的会话对象自带历史，这条留空。
   */
  getMessages?(limit?: number): Promise<unknown>;
  /**
   * 上游自己的状态快照（rpi 的 get_state：当前模型、思考档位、叶子、队列）。
   * pi 的会话对象自带这些，留空。
   */
  getState?(): Promise<unknown>;
  /**
   * 切模型。没有这条能力的底座会抛 RuntimeCapabilityError，
   * 调用方据此给出可读提示，而不是发一条永远没人处理的命令。
   */
  setModel?(provider: string | null, modelId: string): Promise<RuntimeModelSelection>;
  dispose(): Promise<void>;
}

export interface AgentRuntimeHost {
  readonly id: AgentRuntimeId;
  start(): Promise<void>;
  createSession(options?: { sessionId?: string }): Promise<AgentRuntimeSession>;
  dispose(): Promise<void>;
}

/** 底座不支持某个能力：调用方该换路径，而不是重试。 */
export class RuntimeCapabilityError extends Error {
  readonly runtimeId: AgentRuntimeId;
  readonly capability: RuntimeCapability;

  constructor(runtimeId: AgentRuntimeId, capability: RuntimeCapability, detail: string) {
    super(`${runtimeId} 底座不支持 ${capability}：${detail}`);
    this.name = "RuntimeCapabilityError";
    this.runtimeId = runtimeId;
    this.capability = capability;
  }
}

/** 设置里选了某个底座，但它的会话链路还没接通 —— 明确失败，不静默降级。 */
export class RuntimeNotWiredError extends Error {
  readonly runtimeId: AgentRuntimeId;

  constructor(runtimeId: AgentRuntimeId, detail: string) {
    super(`${runtimeId} 底座的会话链路尚未接通：${detail}`);
    this.name = "RuntimeNotWiredError";
    this.runtimeId = runtimeId;
  }
}

export function assertRuntimeCapability(
  session: AgentRuntimeSession,
  capability: RuntimeCapability,
): void {
  if (session.capabilities.has(capability)) return;
  throw new RuntimeCapabilityError(
    session.runtimeId,
    capability,
    `该会话只提供 ${[...session.capabilities].join(", ") || "无能力"}`,
  );
}
