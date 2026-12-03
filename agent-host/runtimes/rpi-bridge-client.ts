/**
 * 和 Rust 边件 `rust-bridge` 说话。
 *
 * 为什么还要一层客户端：边件把「双流背压 + 帧上限 + 事件落盘」搬到了 Rust，
 * 但 agent-host 仍然需要一个有状态的 NDJSON 对端 —— 起进程、等 ready、
 * 按 id 对账、退订、收尸，这些留在 TS 侧最省事（生命周期本来就归 Host）。
 *
 * 协议见 rust-bridge/README.md：请求是 `{id, op, message?}`，响应是
 * `{type:"response", id, ok, result}`，事件包在 `{type:"event", frame}` 里。
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { readRpiHandshake, type RpiEventFrame, type RpiHandshake, type RpiReadyFrame } from "./rpi-protocol.ts";
import type { RpiSpawn } from "./rpi-client.ts";

export class RpiBridgeError extends Error {
  readonly frame: unknown;

  constructor(message: string, frame?: unknown) {
    super(message);
    this.name = "RpiBridgeError";
    this.frame = frame;
  }
}

export interface RpiBridgeClientOptions {
  /** rust-bridge 可执行文件。 */
  bridgePath: string;
  /** 边件要拉起的 rpi 本体。 */
  rpiPath: string;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** 事件落盘路径；null/省略表示不落盘。 */
  journalPath?: string | null;
  /** rpi 会话落盘目录（不传会被 rpi 写进 <cwd>/.rpi/sessions）。 */
  sessionDir?: string | null;
  readyTimeoutMs?: number;
  requestTimeoutMs?: number;
  spawnImpl?: RpiSpawn;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

const DEFAULT_READY_TIMEOUT_MS = 25_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;

export class RpiBridgeClient {
  private readonly options: RpiBridgeClientOptions;
  private child: ChildProcessWithoutNullStreams | null = null;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly listeners = new Set<(frame: RpiEventFrame) => void>();
  private nextId = 1;
  private stderrLines: string[] = [];
  private handshakeValue: RpiHandshake | null = null;
  private readyWaiter: { resolve: () => void; reject: (error: Error) => void; timer: NodeJS.Timeout } | null =
    null;
  private readySettled = false;

  constructor(options: RpiBridgeClientOptions) {
    this.options = options;
  }

  get running(): boolean {
    return this.child !== null;
  }

  get handshake(): RpiHandshake | null {
    return this.handshakeValue;
  }

  onEvent(listener: (frame: RpiEventFrame) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async start(): Promise<void> {
    if (this.child) return;
    const spawnImpl = this.options.spawnImpl ?? (spawn as unknown as RpiSpawn);
    const args = ["--rpi", this.options.rpiPath, "--cwd", this.options.cwd];
    if (this.options.journalPath) args.push("--journal", this.options.journalPath);
    if (this.options.sessionDir) args.push("--session-dir", this.options.sessionDir);
    this.stderrLines = [];
    this.readySettled = false;
    this.handshakeValue = null;
    const child = spawnImpl(this.options.bridgePath, args, {
      cwd: this.options.cwd,
      env: this.options.env ?? process.env,
      windowsHide: true,
      stdio: "pipe",
    });
    this.child = child;

    createInterface({ input: child.stdout }).on("line", (line) => {
      this.handleLine(line);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString("utf8").split(/\r?\n/)) {
        if (!line.trim()) continue;
        this.stderrLines.push(line);
      }
      if (this.stderrLines.length > 20) this.stderrLines = this.stderrLines.slice(-20);
    });
    child.on("error", (error: Error) => {
      this.failAll(new RpiBridgeError(`rust-bridge 启动失败：${error.message}`));
    });
    child.on("exit", (code, signal) => {
      this.child = null;
      const tail = this.stderrLines.length > 0 ? `\n${this.stderrLines.join("\n")}` : "";
      this.failAll(
        new RpiBridgeError(`rust-bridge 已退出（code=${String(code)}, signal=${String(signal)}）${tail}`),
      );
    });

    await this.waitForReady();
  }

  /** op 见 rust-bridge/README.md；响应 ok:false 直接抛。 */
  request<T = unknown>(op: string, payload: Record<string, unknown> = {}, timeoutMs?: number): Promise<T> {
    const child = this.child;
    if (!child) return Promise.reject(new RpiBridgeError("rust-bridge 尚未启动"));
    const id = this.nextId++;
    const key = String(id);
    const timeout = timeoutMs ?? this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    const line = `${JSON.stringify({ id, op, ...payload })}\n`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(key);
        reject(new RpiBridgeError(`rust-bridge 命令 ${op} 超时（${timeout}ms）`));
      }, timeout);
      this.pending.set(key, { resolve: resolve as (value: unknown) => void, reject, timer });
      child.stdin.write(line);
    });
  }

  async stop(): Promise<void> {
    const child = this.child;
    if (!child) return;
    try {
      child.stdin.write(`${JSON.stringify({ op: "stop" })}\n`);
    } catch {
      // 管道已断：下面 kill 兜底。
    }
    this.failAll(new RpiBridgeError("rust-bridge 已停止"));
    this.child = null;
    child.stdin.end();
    child.kill();
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let frame: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      frame = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    switch (frame.type) {
      case "ready": {
        const handshake = frame.handshake;
        if (handshake && typeof handshake === "object") {
          // 边件把上游 ready 帧原样塞进 handshake，这里按上游规则解析。
          this.handshakeValue = readRpiHandshake(handshake as RpiReadyFrame);
        }
        this.settleReady();
        return;
      }
      case "response": {
        const rawId = frame.id;
        if (typeof rawId !== "number" && typeof rawId !== "string") return;
        const key = String(rawId);
        const waiter = this.pending.get(key);
        if (!waiter) return;
        this.pending.delete(key);
        clearTimeout(waiter.timer);
        if (frame.ok === false) {
          waiter.reject(new RpiBridgeError(describeBridgeError(frame.error), frame));
        } else {
          waiter.resolve(frame.result);
        }
        return;
      }
      case "event": {
        const inner = frame.frame;
        if (!inner || typeof inner !== "object" || Array.isArray(inner)) return;
        const event = inner as RpiEventFrame;
        if (typeof event.type !== "string") return;
        for (const listener of this.listeners) listener(event);
        return;
      }
      case "error": {
        // 边件级错误（参数错、坏命令）：会话基本不可用了，全部 pending 拒绝。
        this.failAll(new RpiBridgeError(String(frame.message ?? "rust-bridge 报错"), frame));
        return;
      }
      default:
        // log / exit：日志与收尸分别走 stderr 与 exit 事件，这里不打扰调用方。
        return;
    }
  }

  private waitForReady(): Promise<void> {
    if (this.readySettled) return Promise.resolve();
    const timeout = this.options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.readyWaiter = null;
        reject(new RpiBridgeError(`rust-bridge 未在 ${timeout}ms 内就绪`));
      }, timeout);
      this.readyWaiter = { resolve, reject, timer };
    });
  }

  private settleReady(): void {
    this.readySettled = true;
    const waiter = this.readyWaiter;
    if (!waiter) return;
    this.readyWaiter = null;
    clearTimeout(waiter.timer);
    waiter.resolve();
  }

  private failAll(error: Error): void {
    const waiter = this.readyWaiter;
    if (waiter) {
      this.readyWaiter = null;
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    for (const [key, pending] of this.pending) {
      this.pending.delete(key);
      clearTimeout(pending.timer);
      pending.reject(error);
    }
  }
}

function describeBridgeError(error: unknown): string {
  if (typeof error === "string") return error;
  if (error && typeof error === "object") {
    const record = error as Record<string, unknown>;
    for (const key of ["message", "error", "reason"]) {
      const value = record[key];
      if (typeof value === "string" && value.trim()) return value;
    }
    try {
      return JSON.stringify(error);
    } catch {
      return "未知错误";
    }
  }
  return "未知错误";
}
