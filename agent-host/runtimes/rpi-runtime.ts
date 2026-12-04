/**
 * rpi 底座适配：一条 `rpi --mode rpc` 子进程就是一场会话。
 *
 * 传输层有两种实现，对会话来说没有区别：
 *   - 直连（`RpiClient`）：TS 直接和 rpi 的 JSONL 说话，开发时最省事；
 *   - 边件（`RpiBridgeClient` → rust-bridge）：Rust 侧负责背压、帧上限与
 *     事件落盘，打包后的桌面走这条。换实现只换一个 `RpiTransport`。
 *
 * 命令与帧形状见 `rpi-protocol.ts`（上游 `crates/rpi-cli/src/rpc/protocol.rs`）。
 * 一个 host 一条子进程：rpi 的 RPC 进程自带会话状态，多会话共用一个进程会让
 * "这条命令影响谁"变得不可推理；多会话 = 多进程，成本就是一个进程。
 */
import { randomUUID } from "node:crypto";
import {
  RuntimeCapabilityError,
  type AgentRuntimeEvent,
  type AgentRuntimeHost,
  type AgentRuntimeSession,
  type RuntimeCapability,
  type RuntimeModelSelection,
} from "./agent-runtime.ts";
import { RpiClient } from "./rpi-client.ts";
import { RpiBridgeClient, type RpiBridgeClientOptions } from "./rpi-bridge-client.ts";
import { RPI_PI_BASELINE, buildRpiModeArgs, type RpiHandshake } from "./rpi-protocol.ts";

const RPI_CAPABILITIES: ReadonlySet<RuntimeCapability> = new Set<RuntimeCapability>([
  "prompt",
  "abort",
  "events",
  // 上游 protocol.rs 有 set_model（{"type":"set_model","modelId":…,"provider":…}），
  // 所以「切模型」对 rpi 是原生能力，不该被当成不支持。
  "model",
]);

/**
 * 会话只看这六件事。直连与边件的差异全部收在各自实现里，
 * 会话代码不为传输层分支——否则两份实现迟早跑出两种行为。
 */
export interface RpiTransport {
  start(): Promise<void>;
  /** 上游对 prompt 只回 `{accepted:true}`：这是**受理**，不是跑完。 */
  send(text: string): Promise<void>;
  abort(): Promise<void>;
  getState(): Promise<unknown>;
  setModel(provider: string | null, modelId: string): Promise<RuntimeModelSelection>;
  /** 已提交的消息（`session_entry_committed` 只有 entryId，正文得回来取）。 */
  getMessages(limit?: number): Promise<unknown>;
  onEvent(listener: (event: AgentRuntimeEvent) => void): () => void;
  stop(): Promise<void>;
  readonly handshake: RpiHandshake | null;
}

/** 直连：TS 自己起 `rpi --mode rpc`。 */
export function createDirectTransport(options: {
  binaryPath: string;
  args?: readonly string[];
  /** 会话落盘目录（默认会被 rpi 写进项目里的 .rpi/sessions）。 */
  sessionDir?: string | null;
  /** 固定会话 id：重新打开同一场对话时用它接回文件。 */
  sessionId?: string | null;
  /** 接回已有会话文件（必须在 sessionDir 之下）。 */
  resumePath?: string | null;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  readyTimeoutMs?: number;
  requestTimeoutMs?: number;
}): RpiTransport {
  const client = new RpiClient({
    command: options.binaryPath,
    args:
      options.args ??
      buildRpiModeArgs({
        sessionDir: options.sessionDir,
        sessionId: options.sessionId ?? null,
        resumePath: options.resumePath ?? null,
      }),
    cwd: options.cwd,
    env: options.env,
    readyTimeoutMs: options.readyTimeoutMs,
    requestTimeoutMs: options.requestTimeoutMs,
  });
  return {
    start: () => client.start(),
    send: async (text: string) => {
      await client.request("prompt", { message: text });
    },
    abort: async () => {
      await client.request("abort");
    },
    getState: () => client.request("get_state"),
    setModel: (provider, modelId) =>
      client.request(
        "set_model",
        provider ? { modelId, provider } : { modelId },
      ) as Promise<RuntimeModelSelection>,
    getMessages: (limit?: number) =>
      client.request("get_messages", typeof limit === "number" ? { limit } : {}),
    onEvent: (listener) => client.onEvent((frame) => listener(frame)),
    stop: () => client.stop(),
    get handshake() {
      return client.handshake;
    },
  };
}

/** 边件：Rust 侧管进程与落盘，这里只说 op。 */
export function createBridgeTransport(options: RpiBridgeClientOptions): RpiTransport {
  const client = new RpiBridgeClient(options);
  return {
    start: () => client.start(),
    send: async (text: string) => {
      await client.request("send", { message: text });
    },
    abort: async () => {
      await client.request("abort");
    },
    getState: () => client.request("state"),
    setModel: (provider, modelId) =>
      client.request(
        "set_model",
        provider ? { modelId, provider } : { modelId },
      ) as Promise<RuntimeModelSelection>,
    getMessages: (limit?: number) =>
      client.request("get_messages", typeof limit === "number" ? { limit } : {}),
    onEvent: (listener) => client.onEvent((frame) => listener(frame)),
    stop: () => client.stop(),
    get handshake() {
      return client.handshake;
    },
  };
}

/** 从 `get_state` 的结果里宽松地取会话 id：字段名上游改过，几种都认。 */
export function readSessionIdFromState(state: unknown): string | null {
  if (!state || typeof state !== "object") return null;
  const record = state as Record<string, unknown>;
  for (const key of ["sessionId", "session_id", "id"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  const nested = record.session;
  if (nested && typeof nested === "object") {
    const inner = nested as Record<string, unknown>;
    for (const key of ["sessionId", "session_id", "id"]) {
      const value = inner[key];
      if (typeof value === "string" && value.trim()) return value;
    }
  }
  return null;
}

class RpiRuntimeSession implements AgentRuntimeSession {
  readonly runtimeId = "rpi" as const;
  readonly sessionId: string;
  readonly capabilities = RPI_CAPABILITIES;
  /** rpi 没有进程内会话对象。 */
  readonly sdk = null;

  // 不用构造函数参数属性：node 的 type-stripping 不支持它，测试会直接加载失败。
  private readonly transport: RpiTransport;

  constructor(transport: RpiTransport, sessionId: string) {
    this.transport = transport;
    this.sessionId = sessionId;
  }

  async sendPrompt(text: string): Promise<void> {
    await this.transport.send(text);
  }

  async abort(): Promise<void> {
    await this.transport.abort();
  }

  onEvent(listener: (event: AgentRuntimeEvent) => void): () => void {
    return this.transport.onEvent(listener);
  }

  getMessages(limit?: number): Promise<unknown> {
    return this.transport.getMessages(limit);
  }

  getState(): Promise<unknown> {
    return this.transport.getState();
  }

  async setModel(provider: string | null, modelId: string): Promise<RuntimeModelSelection> {
    const result = await this.transport.setModel(provider, modelId);
    return {
      provider: typeof result?.provider === "string" ? result.provider : (provider ?? null),
      modelId: typeof result?.modelId === "string" ? result.modelId : modelId,
    };
  }

  async dispose(): Promise<void> {
    try {
      await this.transport.abort();
    } catch {
      // 已经结束或进程已退：dispose 不该因此失败。
    }
  }
}

export interface RpiRuntimeHostOptions {
  transport: RpiTransport;
}

export class RpiRuntimeHost implements AgentRuntimeHost {
  readonly id = "rpi" as const;
  private readonly options: RpiRuntimeHostOptions;
  private started = false;

  constructor(options: RpiRuntimeHostOptions) {
    this.options = options;
  }

  /** ready 帧自报的能力；未启动时为 null。 */
  get handshake(): RpiHandshake | null {
    return this.started ? this.options.transport.handshake : null;
  }

  get piBaseline(): string {
    return this.handshake?.piBaseline ?? RPI_PI_BASELINE;
  }

  async start(): Promise<void> {
    if (this.started) return;
    await this.options.transport.start();
    this.started = true;
  }

  async createSession(options: { sessionId?: string } = {}): Promise<AgentRuntimeSession> {
    if (!this.started) {
      throw new RuntimeCapabilityError("rpi", "prompt", "host 尚未 start()");
    }
    let sessionId = options.sessionId ?? "";
    if (!sessionId) {
      try {
        sessionId = readSessionIdFromState(await this.options.transport.getState()) ?? "";
      } catch {
        // 上游不答 get_state 也不该让建会话失败：先给个占位 id。
      }
    }
    return new RpiRuntimeSession(this.options.transport, sessionId || `rpi-${randomUUID()}`);
  }

  async dispose(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    await this.options.transport.stop();
  }
}

export function createRpiRuntimeHost(options: RpiRuntimeHostOptions): RpiRuntimeHost {
  return new RpiRuntimeHost(options);
}

/** 便捷构造：直连 rpi 二进制。 */
export function createDirectRpiRuntimeHost(
  options: Parameters<typeof createDirectTransport>[0],
): RpiRuntimeHost {
  return new RpiRuntimeHost({ transport: createDirectTransport(options) });
}

/** 便捷构造：走 rust-bridge 边件。 */
export function createBridgeRpiRuntimeHost(options: RpiBridgeClientOptions): RpiRuntimeHost {
  return new RpiRuntimeHost({ transport: createBridgeTransport(options) });
}
