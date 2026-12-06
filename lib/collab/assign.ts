/*
 * 相对路径，不用 @contract 别名：lib/collab 也被 agent-host 的 tsc 编译，
 * 那份配置没有别名表，用别名会直接把 build:agent-host 卡死。
 */
import type { BoardAssignment, BoardEntry } from "../../contract/domains/board.ts";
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

/**
 * 从**旧记录**的散文里回收派活明细。
 *
 * 为什么需要：`assign` 字段是后加的，之前写进黑板的记录只有一段文本 ——
 * 面板读不到结构化字段，同一条派活就只能是整段散文，历史记录永远长不出卡片。
 * 黑板是 append-only 的，改不得，所以在**读**这一侧补：拿不准则什么都不返回，
 * 渲染退回原文，绝不把普通句子猜成派活。
 *
 * 判定刻意收紧：至少 2 行「席位：任务」，且席位必须是我们认识的（findSeat），
 * 代码块内不算。认错一条比漏掉十条更吵。
 */
/* 上限与 contract/domains/board.ts 同步；lib 层只能按类型引用那边的导出
   （node --test 直接跑 TS，解析不了 @contract 别名），所以数值抄一份，行为锁在单测里。 */
const MAX_ASSIGN = 12;
const MAX_SEAT_CHARS = 60;
const MAX_TASK_CHARS = 300;
const MAX_FILES = 20;
const MAX_REF_CHARS = 300;

const ASSIGN_LINE = /^[-*•·]?\s*(?:@)?([A-Za-z][A-Za-z0-9_-]{0,23})\s*[：:]\s*(\S.*)$/;
const FILES_INLINE = /[(（\s]*(?:files?|文件)\s*[：:]\s*(.+?)[)）]?\s*$/i;

export function recoverAssignFromText(text: string): BoardAssignment[] {
  const rows: BoardAssignment[] = [];
  let fenced = false;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.startsWith("```")) {
      fenced = !fenced;
      continue;
    }
    if (fenced || trimmed.length === 0) continue;
    const match = ASSIGN_LINE.exec(trimmed);
    if (!match) continue;
    const seat = findSeat(match[1]!);
    if (!seat) continue;

    let task = match[2]!.trim();
    let files: string[] | undefined;
    const withFiles = FILES_INLINE.exec(task);
    if (withFiles) {
      const parsed = withFiles[1]!
        .split(/[、,，\s]+/)
        .map((file) => file.replace(/^["'`]|["'`]$/g, "").trim())
        .filter((file) => file.length > 0)
        .slice(0, MAX_FILES)
        .map((file) => file.slice(0, MAX_REF_CHARS));
      if (parsed.length > 0) files = parsed;
      task = task.slice(0, withFiles.index).trim().replace(/[（(,，、]$/, "").trim();
    }
    if (task.length === 0) continue;
    rows.push({
      seat: seat.name.slice(0, MAX_SEAT_CHARS),
      task: task.slice(0, MAX_TASK_CHARS),
      ...(files ? { files } : {}),
    });
    if (rows.length >= MAX_ASSIGN) break;
  }
  /* 只有一行时几乎总是正文里的一句「结论：…」，不当派活。 */
  return rows.length >= 2 ? rows : [];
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
