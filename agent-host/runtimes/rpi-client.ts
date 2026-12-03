/**
 * `rpi --mode rpc` 的 JSONL 客户端。
 *
 * 一行命令进 stdin，一行帧出 stdout；响应靠 `id` 对上请求，其余帧当事件发出去。
 * 刻意不引第三方管道库：这是**唯一**会跑外部二进制的桥，行为要能一眼读完 ——
 * 出问题时是 rpi 的协议变了，不是某个库的背压策略变了。
 *
 * 没有 ready 帧就发命令会得到一条谁也对不上的响应，所以 `start()` 必须等到
 * `{"type":"ready"}` 或超时；超时当成失败，不猜。
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import {
  RPI_MODE_RPC_ARGS,
  describeRpiError,
  isRpiResponseFrame,
  parseRpiFrame,
  readRpiHandshake,
  type RpiEventFrame,
  type RpiHandshake,
  type RpiReadyFrame,
} from "./rpi-protocol.ts";

export class RpiClientError extends Error {
  readonly frame: unknown;

  constructor(message: string, frame?: unknown) {
    super(message);
    this.name = "RpiClientError";
    this.frame = frame;
  }
}

export interface RpiSpawnOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  windowsHide: boolean;
  stdio: "pipe";
}

export type RpiSpawn = (
  command: string,
  args: string[],
  options: RpiSpawnOptions,
) => ChildProcessWithoutNullStreams;

export interface RpiClientOptions {
  /** rpi 可执行文件绝对路径（见 availability.ts）。 */
  command: string;
  args?: readonly string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** 单条命令的等待上限。 */
  requestTimeoutMs?: number;
  /** 等 ready 帧的上限。 */
  readyTimeoutMs?: number;
  /** 测试注入点；生产用 node:child_process 的 spawn。 */
  spawnImpl?: RpiSpawn;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
const DEFAULT_READY_TIMEOUT_MS = 20_000;
/** stderr 只留尾部几行：它是给报错用的，不是日志管道。 */
const STDERR_TAIL_LINES = 20;

export class RpiClient {
  private readonly options: RpiClientOptions;
  private child: ChildProcessWithoutNullStreams | null = null;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly listeners = new Set<(frame: RpiEventFrame) => void>();
  private nextId = 1;
  private stderrLines: string[] = [];
  private readyFrameValue: RpiReadyFrame | null = null;
  private readySettled = false;
  private readyWaiter: { resolve: () => void; reject: (error: Error) => void; timer: NodeJS.Timeout } | null =
    null;

  constructor(options: RpiClientOptions) {
    this.options = options;
  }

  /** 订阅事件帧（`message_update` 等）。返回退订函数。 */
  onEvent(listener: (frame: RpiEventFrame) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  get running(): boolean {
    return this.child !== null;
  }

  /** 上游 ready 帧（含 supportedCommands/Events）；未就绪时为 null。 */
  get readyFrame(): RpiReadyFrame | null {
    return this.readyFrameValue;
  }

  /** ready 帧解析出的能力快照；未就绪时为 null。 */
  get handshake(): RpiHandshake | null {
    return this.readyFrameValue ? readRpiHandshake(this.readyFrameValue) : null;
  }

  async start(): Promise<void> {
    if (this.child) return;
    const spawnImpl = this.options.spawnImpl ?? (spawn as unknown as RpiSpawn);
    const args = [...(this.options.args ?? RPI_MODE_RPC_ARGS)];
    this.stderrLines = [];
    this.readyFrameValue = null;
    this.readySettled = false;
    const child = spawnImpl(this.options.command, args, {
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
      const text = chunk.toString("utf8");
      for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue;
        this.stderrLines.push(line);
      }
      if (this.stderrLines.length > STDERR_TAIL_LINES) {
        this.stderrLines = this.stderrLines.slice(-STDERR_TAIL_LINES);
      }
    });
    child.on("error", (error: Error) => {
      this.failAll(new RpiClientError(`rpi 进程启动失败：${error.message}`));
    });
    child.on("exit", (code, signal) => {
      this.child = null;
      const tail = this.stderrLines.length > 0 ? `\n${this.stderrLines.join("\n")}` : "";
      this.failAll(
        new RpiClientError(`rpi 进程已退出（code=${String(code)}, signal=${String(signal)}）${tail}`),
      );
    });

    await this.waitForReady();
  }

  /** 发一条命令并等它的响应；响应 `status:"error"` 直接抛出。 */
  request<T = unknown>(type: string, payload: Record<string, unknown> = {}, timeoutMs?: number): Promise<T> {
    const child = this.child;
    if (!child) return Promise.reject(new RpiClientError("rpi client 尚未启动"));
    const id = this.nextId++;
    const key = String(id);
    const timeout = timeoutMs ?? this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    const line = `${JSON.stringify({ id, type, ...payload })}\n`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(key);
        reject(new RpiClientError(`rpi 命令 ${type} 超时（${timeout}ms）`));
      }, timeout);
      this.pending.set(key, { resolve: resolve as (value: unknown) => void, reject, timer });
      child.stdin.write(line);
    });
  }

  /** 先请上游体面退出，再兜底 kill；重复调用无副作用。 */
  async stop(): Promise<void> {
    const child = this.child;
    if (!child) return;
    try {
      child.stdin.write(`${JSON.stringify({ type: "stop" })}\n`);
    } catch {
      // 管道已断：下面 kill 兜底。
    }
    this.failAll(new RpiClientError("rpi client 已停止"));
    this.child = null;
    child.stdin.end();
    child.kill();
  }

  private handleLine(line: string): void {
    const frame = parseRpiFrame(line);
    if (!frame) return;
    if (frame.type === "ready") {
      // RpiEventFrame 的 type 是宽 string，这里的窄化靠显式构造而不是类型守卫。
      this.readyFrameValue = { ...frame, type: "ready" } as RpiReadyFrame;
      this.settleReady();
      return;
    }
    if (isRpiResponseFrame(frame)) {
      if (frame.id === null) return;
      const key = String(frame.id);
      const waiter = this.pending.get(key);
      if (!waiter) return;
      this.pending.delete(key);
      clearTimeout(waiter.timer);
      if (frame.status === "error") {
        waiter.reject(new RpiClientError(describeRpiError(frame.error), frame));
      } else {
        waiter.resolve(frame.result);
      }
      return;
    }
    for (const listener of this.listeners) listener(frame);
  }

  private waitForReady(): Promise<void> {
    if (this.readySettled) return Promise.resolve();
    const timeout = this.options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.readyWaiter = null;
        reject(new RpiClientError(`rpi 未在 ${timeout}ms 内就绪`));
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

  /** 进程没了：所有在等的命令都得知道，不能让调用方挂到超时。 */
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
