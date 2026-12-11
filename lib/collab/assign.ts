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
    /**
     * `assign:coder` 与 `assign:seat:coder` 都要认。
     *
     * 面板的派活正文里写着「board post 的 refs 写 assign:<coder|ui|qa|ops>」，而
     * 宿主的提示词、模型自己写的记录、以及历史黑板里大量使用 `assign:seat:coder`
     * —— 旧正则 `^assign:([a-z]+)$` 只匹配冒号后一段，于是带 seat: 前缀的那条
     * 谁都匹配不上：面板上看得见「已派给 UI」，实际没有拉起任何席位，人只能看到
     * 「发了指令但没动静」。两种写法只差一个前缀，没必要让人记哪一个才对。
     */
    const match = /^assign:(?:seat:)?([a-z][a-z0-9_-]*)$/i.exec(ref.trim());
    if (!match) continue;
    const seat = findSeat(match[1]!);
    if (seat) return { seatId: seat.id, text: entry.text };
  }
  const text = entry.text.trim();
  const mention = /^@([a-z]+)\s*/i.exec(text);
  if (mention) {
    const seat = findSeat(mention[1]!);
    if (seat) return { seatId: seat.id, text: text.slice(mention[0].length).trim() };
  }
  /**
   * 正文里点名也算：人在面板里习惯先描述再 @人（"附件 404 还没好，@coder 你看下"），
   * 或者标题带一句前缀。只看行首的话，这类派活会静默沉底。
   * 收紧到「@ + 认识的席位列名」，且正文去掉 mention 后仍有内容 —— 认错一条会真的
   * 拉起一个子 Agent（烧 token、改文件）。多个席位一起点名时只认第一个，
   * 要真并行请用结构化 assign。
   */
  /* 前缀分隔符要含中日韩标点：中文里点名前是"，" "。" 而没有空格。 */
  const inline = /(?:^|[\s，。；、,;:！!？?])@([a-z]+)(?![a-z0-9_-])/i.exec(text);
  if (!inline) return null;
  const seat = findSeat(inline[1]!);
  if (!seat) return null;
  const task = (text.slice(0, inline.index) + text.slice(inline.index + inline[0].length)).trim();
  if (!task) return null;
  return { seatId: seat.id, text: task };
}

/**
 * 人在输入框里 `@` 选中的**人** → 黑板 refs。
 *
 * 这是 agent id 与 seat id 唯一会混的地方，所以收敛成一个纯函数：
 * `mentions[].id` 是子 Agent 的 id（可能是 uuid），`name` 才是人对席位的叫法
 * （"UI"）。以前这里直接写 `assign:<id>`，而下游（本文件的 parseSeatAssignment、
 * Host 的 planSeatDispatch）只按**席位名**认 —— `assign:<uuid>` 于是等于什么都没说：
 * 板上看着点过名，实际一个席位都不会被拉起来，而且失败是静默的。
 *
 * 规则：认得出席位就写 `assign:<seatId>`（下游唯一认的写法），
 * 认不出就写 `to:<agentId>` —— "这条是给某个人看的"，不是派活。
 */
export function mentionRefs(
  mentions: readonly { id: string; name: string }[],
): string[] | undefined {
  const refs = new Set<string>();
  for (const row of mentions) {
    const seat = findSeat(row.id) ?? findSeat(row.name);
    if (seat) refs.add("assign:" + seat.id);
    else if (row.id.trim().length > 0) refs.add("to:" + row.id.trim());
  }
  return refs.size > 0 ? [...refs] : undefined;
}
