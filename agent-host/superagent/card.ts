/**
 * card：把 overview 变成一个"卡片模型"，UI 只负责画。
 *
 * 为什么要有这一层：面板最容易失控的地方是"文案与排序散在 JSX 里"——
 * 三个人改三处，同一件事在不同位置说不同的话。这里把三件事钉死：
 *   1. **顺序**：等人 > 在干 > 空闲 > 它会接什么 > 没说出口 > 卡住；
 *   2. **上限**：每段最多 5 条 + "还有 N 条"，保证卡片高度可预测；
 *   3. **文案**：状态与动作的措辞只有这一份（中文），UI 不许自己编。
 *
 * 空态也是内容：observe 模式下"还没有候选"本身就是要给人看的信息，不能整段消失。
 */
import type { Overview, TicketRow } from "./views.ts";

export type CardTone = "ok" | "busy" | "attention" | "off";

export interface CardRow {
  id: string;
  title: string;
  /** 右侧的小字：走的是状态，不是描述。 */
  meta?: string;
  /** 等人时才有的那一个问题（原文，不截断到看不懂）。 */
  question?: string;
  /** 点击去哪儿。 */
  action?: { kind: "ticket" | "thread" | "decision" | "effect"; ref: string };
}

export interface CardSection {
  kind: "attention" | "working" | "idle" | "wouldAccept" | "dropped" | "problems";
  title: string;
  /** 这一段为空时要显示的话；不给就是"空了整段隐藏"。 */
  empty?: string;
  rows: CardRow[];
  /** 超上限时剩下的条数。 */
  more?: number;
  /** 只有 problem 段用到：是不是让整张卡变色。 */
  alarming?: boolean;
}

export interface CardModel {
  status: { tone: CardTone; label: string; detail?: string };
  sections: CardSection[];
  counts: { open: number; ended: number; decisions: number };
  actions: { id: "pause" | "resume" | "openState"; label: string }[];
}

export interface CardOptions {
  /** 卡片一次最多列几条（默认 5）。 */
  limit?: number;
  /** 当前 accept 模式：observe 时 wouldAccept 段即使为空也要出现。 */
  mode?: "off" | "observe" | "auto";
  /** 是否暂停（决定 status 与动作）。 */
  paused?: boolean;
}

/** 等人时的措辞：一句一个小动作，不写"处理中"。 */
const ACTION_TEXT: Record<NonNullable<TicketRow["action"]>, string> = {
  delivery: "消息没送达",
  answer: "等回答",
  review: "等看结果",
  blocked: "受阻",
  failed: "失败",
};

export function cardOf(overview: Overview, options: CardOptions = {}): CardModel {
  const limit = Math.max(1, options.limit ?? 5);
  const slice = <T>(rows: T[]): { rows: T[]; more?: number } =>
    rows.length > limit ? { rows: rows.slice(0, limit), more: rows.length - limit } : { rows };

  const attention = slice(overview.person.map((row) => ({
    id: row.id,
    title: row.title,
    meta: row.action ? ACTION_TEXT[row.action] : "等人",
    ...(row.question ? { question: row.question } : {}),
    action: { kind: "ticket" as const, ref: row.id },
  })));
  const working = slice(overview.working.map((row) => ({
    id: row.id, title: row.title, meta: "在干", action: { kind: "ticket" as const, ref: row.id },
  })));
  const idle = slice(overview.idle.map((row) => ({
    id: row.id, title: row.title, meta: "等新消息", action: { kind: "ticket" as const, ref: row.id },
  })));
  const wouldAccept = slice(overview.wouldAccept.map((row) => ({
    id: row.decisionId,
    title: row.title ?? "（没有标题）",
    meta: [row.scope, row.rules?.length ? row.rules.join(" · ") : undefined].filter(Boolean).join(" ｜ ") || undefined,
    action: { kind: "decision" as const, ref: row.decisionId },
  })));
  const dropped = slice(overview.droppedMessages.map((row) => ({
    id: row.id,
    title: clip(row.text, 60),
    meta: row.reason === "channelGone" ? "会话已不存在" : row.reason === "withdrawn" ? "已撤回" : "未发出",
    ...(row.ticketId ? { action: { kind: "ticket" as const, ref: row.ticketId } } : {}),
  })));
  const problems = slice(overview.struggling.map((row) => ({
    id: `${row.kind}:${row.key}`,
    title: `${row.kind} · ${clip(row.error, 60)}`,
    meta: `失败 ${row.attempts} 次`,
    action: { kind: "effect" as const, ref: row.key },
  })));

  const sections: CardSection[] = [
    { kind: "attention", title: "等人", rows: attention.rows, ...(attention.more ? { more: attention.more } : {}) },
    { kind: "working", title: "在干", rows: working.rows, ...(working.more ? { more: working.more } : {}) },
    { kind: "idle", title: "空闲", rows: idle.rows, ...(idle.more ? { more: idle.more } : {}) },
    {
      kind: "wouldAccept",
      title: "它会接什么",
      rows: wouldAccept.rows,
      ...(wouldAccept.more ? { more: wouldAccept.more } : {}),
      // observe 下这段即使空也要出现：空 = "还没看到值得接的单"，那本身就是结论。
      ...(options.mode === "observe" && !wouldAccept.rows.length ? { empty: "还没看到值得接的单" } : {}),
    },
    { kind: "dropped", title: "没说出口", rows: dropped.rows, ...(dropped.more ? { more: dropped.more } : {}) },
    { kind: "problems", title: "卡住", rows: problems.rows, alarming: problems.rows.length > 0, ...(problems.more ? { more: problems.more } : {}) },
  ];

  // 空段隐藏（wouldAccept 例外：observe 下带 empty 文案保留）。
  const visible = sections.filter((section) => section.rows.length > 0 || section.empty);

  const tone: CardTone = options.paused
    ? "off"
    : problems.rows.length > 0 || attention.rows.length > 0
      ? "attention"
      : working.rows.length > 0
        ? "busy"
        : "ok";
  const label = options.paused ? "已暂停" : tone === "attention" ? "需要人" : tone === "busy" ? "在干" : "安静";
  const detail = overview.struggling.length
    ? `${overview.struggling.length} 项卡住`
    : overview.droppedMessages.length
      ? `${overview.droppedMessages.length} 条没发出去`
      : undefined;

  return {
    status: { tone, label, ...(detail ? { detail } : {}) },
    sections: visible,
    counts: overview.counts,
    actions: [{ id: options.paused ? "resume" : "pause", label: options.paused ? "继续" : "暂停" }, { id: "openState", label: "详情" }],
  };
}

function clip(text: string, limit: number): string {
  const trimmed = (text ?? "").replace(/\s+/g, " ").trim();
  return trimmed.length > limit ? `${trimmed.slice(0, limit)}…` : trimmed;
}
