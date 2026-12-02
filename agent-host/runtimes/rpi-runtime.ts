/**
 * rpi 底座适配：一条 `rpi --mode rpc` 子进程就是一场会话。
 *
 * 命令与帧形状见 `rpi-protocol.ts`（上游 `crates/rpi-cli/src/rpc/protocol.rs`）：
 *   prompt  → `{"type":"prompt","message":"…"}`（上游还支持 contentBlocks）
 *   abort   → `{"type":"abort"}`
 *   get_state → 取会话 id
 * 事件（`message_update` 等）从 stdout 帧流里来，原样交给订阅者。
 *
 * 一个 host 一条子进程：rpi 的 RPC 进程本身带会话状态，多会话共用一个进程
 * 会让"这条命令影响谁"变得不可推理。多会话 = 多个 host，成本是一个进程。
 */
import { randomUUID } from "node:crypto";
import {
  RuntimeCapabilityError,
  type AgentRuntimeEvent,
  type AgentRuntimeHost,
  type AgentRuntimeSession,
  type RuntimeCapability,
} from "./agent-runtime.ts";
import { RpiClient, type RpiClientOptions } from "./rpi-client.ts";
import { RPI_PI_BASELINE, type RpiHandshake } from "./rpi-protocol.ts";

const RPI_CAPABILITIES: ReadonlySet<RuntimeCapability> = new Set<RuntimeCapability>([
  "prompt",
  "abort",
  "events",
]);

export interface RpiRuntimeHostOptions {
  binaryPath: string;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  readyTimeoutMs?: number;
  requestTimeoutMs?: number;
  /** 测试注入点：替换整个 RpiClient。 */
  createClient?: (options: RpiClientOptions) => RpiClient;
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
  private readonly client: RpiClient;

  constructor(client: RpiClient, sessionId: string) {
    this.client = client;
    this.sessionId = sessionId;
  }

  async sendPrompt(text: string): Promise<void> {
    // 上游的 legacy 形状：`{"type":"prompt","message":"…"}`。
    await this.client.request("prompt", { message: text });
  }

  async abort(): Promise<void> {
    await this.client.request("abort");
  }

  onEvent(listener: (event: AgentRuntimeEvent) => void): () => void {
    return this.client.onEvent((frame) => listener(frame));
  }

  async dispose(): Promise<void> {
    try {
      await this.abort();
    } catch {
      // 已经结束或进程已退：dispose 不该因此失败。
    }
  }
}

export class RpiRuntimeHost implements AgentRuntimeHost {
  readonly id = "rpi" as const;
  private readonly options: RpiRuntimeHostOptions;
  private client: RpiClient | null = null;

  constructor(options: RpiRuntimeHostOptions) {
    this.options = options;
  }

  /** ready 帧自报的能力；未启动时为 null。 */
  get handshake(): RpiHandshake | null {
    return this.client?.handshake ?? null;
  }

  get piBaseline(): string {
    return this.handshake?.piBaseline ?? RPI_PI_BASELINE;
  }

  async start(): Promise<void> {
    if (this.client) return;
    const client =
      this.options.createClient?.({
        command: this.options.binaryPath,
        cwd: this.options.cwd,
        env: this.options.env,
        readyTimeoutMs: this.options.readyTimeoutMs,
        requestTimeoutMs: this.options.requestTimeoutMs,
      }) ??
      new RpiClient({
        command: this.options.binaryPath,
        cwd: this.options.cwd,
        env: this.options.env,
        readyTimeoutMs: this.options.readyTimeoutMs,
        requestTimeoutMs: this.options.requestTimeoutMs,
      });
    await client.start();
    this.client = client;
  }

  async createSession(options: { sessionId?: string } = {}): Promise<AgentRuntimeSession> {
    const client = this.client;
    if (!client) {
      throw new RuntimeCapabilityError("rpi", "prompt", "host 尚未 start()");
    }
    let sessionId = options.sessionId ?? "";
    if (!sessionId) {
      try {
        sessionId = readSessionIdFromState(await client.request("get_state")) ?? "";
      } catch {
        // 上游不答 get_state 也不该让建会话失败：先给个占位 id。
      }
    }
    return new RpiRuntimeSession(client, sessionId || `rpi-${randomUUID()}`);
  }

  async dispose(): Promise<void> {
    const client = this.client;
    this.client = null;
    await client?.stop();
  }
}

export function createRpiRuntimeHost(options: RpiRuntimeHostOptions): RpiRuntimeHost {
  return new RpiRuntimeHost(options);
}
