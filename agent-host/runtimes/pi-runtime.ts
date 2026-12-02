/**
 * pi 底座适配：把 SDK 会话包成 `AgentRuntimeSession`。
 *
 * 为什么窄接口的方法在这里是**抛错**而不是转发：
 * pi 会话的 prompt / 事件 / 工具装载都长在 `AgentSessionWrapper`
 * (`rpc-manager.ts`) 上——转发的代价是把这个 wrapper 也搬进适配层，等于
 * 重写一遍会话生命周期。适配层的职责是**说清边界**：给调用方 SDK 对象和
 * `sdk-session` 能力，其余能力明确拒绝，而不是做一件看起来一样的事。
 *
 * 想接管 pi 的 prompt，得先把 wrapper 的驱动面抽出来，那是独立的一步。
 */
import {
  RuntimeCapabilityError,
  type AgentRuntimeEvent,
  type AgentRuntimeHost,
  type AgentRuntimeSession,
  type RuntimeCapability,
} from "./agent-runtime.ts";

/** 只用到 SDK 会话的两个字段，避免把整张类型拖进适配层。 */
export interface PiSdkSessionLike {
  sessionId?: string;
  [key: string]: unknown;
}

export interface PiRuntimeSessionResult {
  session: PiSdkSessionLike;
  /** 会话可能被 SDK 改名（fork 场景），优先用它。 */
  realSessionId?: string;
}

export interface PiRuntimeHostOptions {
  /** 生产传 sdk-adapter 的 `createHostAgentSession`；测试传一个假工厂。 */
  createSession: (sessionId?: string) => Promise<PiRuntimeSessionResult>;
}

const PI_CAPABILITIES: ReadonlySet<RuntimeCapability> = new Set<RuntimeCapability>(["sdk-session"]);

const NOT_WIRED_DETAIL =
  "pi 会话由 rpc-manager 的 AgentSessionWrapper 驱动；请直接使用返回的 sdk 会话对象";

class PiRuntimeSession implements AgentRuntimeSession {
  readonly runtimeId = "pi" as const;
  readonly sessionId: string;
  readonly capabilities = PI_CAPABILITIES;
  readonly sdk: PiSdkSessionLike;

  constructor(session: PiSdkSessionLike, sessionId: string) {
    this.sdk = session;
    this.sessionId = sessionId;
  }

  sendPrompt(): Promise<void> {
    return Promise.reject(new RuntimeCapabilityError("pi", "prompt", NOT_WIRED_DETAIL));
  }

  abort(): Promise<void> {
    return Promise.reject(new RuntimeCapabilityError("pi", "abort", NOT_WIRED_DETAIL));
  }

  onEvent(): () => void {
    throw new RuntimeCapabilityError("pi", "events", NOT_WIRED_DETAIL);
  }

  async dispose(): Promise<void> {
    /* 会话归 rpc-manager 的注册表管，适配层不越权销毁。 */
  }
}

export class PiRuntimeHost implements AgentRuntimeHost {
  readonly id = "pi" as const;
  private readonly options: PiRuntimeHostOptions;

  constructor(options: PiRuntimeHostOptions) {
    this.options = options;
  }

  async start(): Promise<void> {
    /* 进程内 SDK，没有需要预热的副作用。 */
  }

  async createSession(options: { sessionId?: string } = {}): Promise<AgentRuntimeSession> {
    const result = await this.options.createSession(options.sessionId);
    const sessionId = result.realSessionId ?? result.session.sessionId ?? options.sessionId ?? "";
    return new PiRuntimeSession(result.session, sessionId);
  }

  async dispose(): Promise<void> {
    /* 生命周期归 rpc-manager。 */
  }
}

export function createPiRuntimeHost(options: PiRuntimeHostOptions): PiRuntimeHost {
  return new PiRuntimeHost(options);
}

/** 供事件分流用：pi 的事件是 AgentRuntimeEvent 的天然形状。 */
export type PiRuntimeEvent = AgentRuntimeEvent;
