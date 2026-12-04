/**
 * worker 侧的黑板客户端：把一次 board 调用变成「发一帧 → 等一帧」。
 *
 * 关键约束是**不能把 worker 挂死**：Host 崩了、子进程被 kill、帧丢了，都必须
 * 在超时后以错误返回给 agent（它会自己决定要不要重试），而不是永远等下去。
 * 所以每个请求都带超时，超时就拒绝并把它从等待表里摘掉。
 */
import type { BoardEntry } from "../contract/domains/board.ts";
import type { RemoteBoardOp, RemoteBoardResult } from "./board-transport.ts";

export interface WorkerBoardRequestFrame {
  type: "board";
  requestId: string;
  op: RemoteBoardOp;
  input: Record<string, unknown>;
}

export interface WorkerBoardResponseFrame {
  type: "board-result";
  requestId: string;
  ok: boolean;
  text?: string;
  head?: number;
  entries?: BoardEntry[];
  error?: string;
}

/** 普通请求的默认超时；wait 会按它自己的 timeoutMs 再加缓冲。 */
const DEFAULT_TIMEOUT_MS = 30_000;
const WAIT_TIMEOUT_BUFFER_MS = 5_000;

interface Pending {
  resolve: (result: RemoteBoardResult) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class WorkerBoardClient {
  private readonly send: (frame: WorkerBoardRequestFrame) => void;
  private readonly pending = new Map<string, Pending>();
  private seq = 0;

  private readonly defaultTimeoutMs: number;

  constructor(
    send: (frame: WorkerBoardRequestFrame) => void,
    options: { timeoutMs?: number } = {},
  ) {
    this.send = send;
    this.defaultTimeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /** 等待中的请求数（测试与关停前检查用）。 */
  get pendingCount(): number {
    return this.pending.size;
  }

  request(op: RemoteBoardOp, input: Record<string, unknown> = {}): Promise<RemoteBoardResult> {
    const requestId = `board-${++this.seq}`;
    const waitMs = typeof input.timeoutMs === "number" ? input.timeoutMs : 0;
    const timeoutMs =
      op === "wait" ? waitMs + WAIT_TIMEOUT_BUFFER_MS : this.defaultTimeoutMs;
    return new Promise<RemoteBoardResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`board request timed out after ${timeoutMs}ms (${op})`));
      }, timeoutMs);
      (timer as unknown as { unref?: () => void }).unref?.();
      this.pending.set(requestId, { resolve, reject, timer });
      try {
        this.send({ type: "board", requestId, op, input });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(requestId);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  /** Host 回来一帧：命中就结算，没命中（迟到的应答）直接丢弃。 */
  settle(frame: WorkerBoardResponseFrame): void {
    const pending = this.pending.get(frame.requestId);
    if (!pending) return;
    this.pending.delete(frame.requestId);
    clearTimeout(pending.timer);
    if (!frame.ok) {
      pending.reject(new Error(frame.error ?? "board request failed"));
      return;
    }
    pending.resolve({
      text: frame.text ?? "",
      head: frame.head ?? 0,
      entries: frame.entries ?? [],
    });
  }

  /** 进程退出前把等待中的请求全部拒掉，别让 agent 卡在空等上。 */
  rejectAll(reason: string): void {
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
    }
    this.pending.clear();
  }
}
