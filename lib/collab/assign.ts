import type { BoardEntry } from "@contract/domains/board";
import { findSeat } from "./team.ts";

/**
 * 黑板上的一条"派活给席位"记录。
 *
 * 协议刻意用 ref 而不是自然语言：主 Agent 只要 post 一条带 `assign:<seat>` ref 的
 * 记录，面板就会把这件事交给对应席位（按名字接替占位卡）。用户自己写 `@coder ...`
 * 也走同一条路，不需要额外的 UI。
 */
export interface SeatAssignment {
  seatId: string;
  /** 去掉 @mention 之后的任务正文。 */
  text: string;
}

export function parseSeatAssignment(entry: BoardEntry): SeatAssignment | null {
  for (const ref of entry.refs ?? []) {
    const match = /^assign:([a-z]+)$/i.exec(ref.trim());
    if (!match) continue;
    const seat = findSeat(match[1]!);
    if (seat) return { seatId: seat.id, text: entry.text };
  }
  const mention = /^@([a-z]+)\s*/i.exec(entry.text.trim());
  if (!mention) return null;
  const seat = findSeat(mention[1]!);
  if (!seat) return null;
  return { seatId: seat.id, text: entry.text.trim().slice(mention[0].length).trim() };
}
