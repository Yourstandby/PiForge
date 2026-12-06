/**
 * 黑板的**远端通道**：让「不在 Host 进程里」的 agent 用同一块黑板。
 *
 * 跨进程不能各写各的文件：JSONL 的追加是原子的，但 `seq` 是每个进程各自数出来的，
 * 两个 worker 同时写就会撞号 —— 撞号之后游标语义全废（"我读到第 7 条"到底指哪条？）。
 * 所以 seq 只能有一个权威：Host。worker 侧只发请求、领结果。
 *
 * 这一层就是那段可替换的插头：同进程（子 agent / 舰队）走本地 CollabBoard，
 * worker 进程启动时装上远端实现，扩展代码一行不用改。
 */
import type { BoardEntry } from "../contract/domains/board.ts";

export type RemoteBoardOp = "post" | "read" | "wait";

export interface RemoteBoardCall {
  op: RemoteBoardOp;
  input: Record<string, unknown>;
}

export interface RemoteBoardResult {
  text: string;
  head: number;
  entries: BoardEntry[];
}

export type RemoteBoardTransport = (call: RemoteBoardCall) => Promise<RemoteBoardResult>;

let transport: RemoteBoardTransport | null = null;

/** 装上远端实现（worker 启动时调用）。传 null 恢复本地黑板。 */
export function setRemoteBoardTransport(next: RemoteBoardTransport | null): void {
  transport = next;
}

export function getRemoteBoardTransport(): RemoteBoardTransport | null {
  return transport;
}

/** 测试钩子：清空插头。 */
export function resetRemoteBoardTransportForTest(): void {
  transport = null;
}
