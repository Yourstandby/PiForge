/**
 * 「需要人拍板」只在这里判定一次。
 *
 * 两件事都归它：
 *   1. 板上还挂着的未决提问（子 Agent post 的 question）；
 *   2. 一条提问里能抠出几个候选答案（渲染层把候选做成按钮，让人点一下就走）。
 *
 * 选项一律从**原文**里抠，不替人编答案：模型提问时几乎都会写 `1. … 2. …`
 * 或 `A 还是 B`，照着画成按钮比让人把同样的字再打一遍稳；抠不出来就返回空，
 * 由渲染层给「继续 / 等一下」这类通用出口，绝不假装读懂了。
 */
import type { BoardEntry } from "@contract/domains/board";

export interface DecisionChoice {
  id: string;
  label: string;
}

/** 一条提问最多给几个按钮：再多就不叫「选一个」了。 */
export const MAX_CHOICES = 4;
/** 选项文案上限：超过这个长度是一句话，不是一个选项。 */
const MAX_LABEL = 90;

/** 列表行：`1.` `1、` `(1)` `-` `*` `•` `A.` —— 模型写选项的常见几种。 */
const LIST_LINE = /^\s*(?:\(?\d{1,2}\)?[.、)．]|[-*•·]|[A-Za-z][.、)．])\s*(\S.*)$/;
/**
 * 行内二选一：「A 还是 B」「A 或者 B」「A / B」「A or B」「A｜B」。
 * `/` 与 `or` 两侧必须留空格，否则 `前后端/接口` 这种词会被劈开。
 */
const INLINE_SPLIT = /\s*(?:还是|或者)\s*|\s+or\s+|\s+\/\s+|\s*｜\s*/;
/** 自动 loop 写的人审门提问（`<taskId> 等你批：…`）：它有自己的一套按钮。 */
const APPROVAL_QUESTION = /^\S+ 等你批/;

function tidy(label: string): string {
  return label
    .replace(/\*\*|__|`/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[\s"“”'‘’]+/, "")
    .replace(/[\s"“”'‘’]+$/, "")
    .replace(/[；;，,。.．:：、]+$/, "")
    .trim();
}

function pack(labels: readonly string[]): DecisionChoice[] {
  const seen = new Set<string>();
  const out: DecisionChoice[] = [];
  for (const raw of labels) {
    const label = tidy(raw).slice(0, MAX_LABEL);
    const key = label.toLowerCase();
    if (label.length === 0 || seen.has(key)) continue;
    seen.add(key);
    out.push({ id: "c" + out.length, label });
    if (out.length >= MAX_CHOICES) break;
  }
  /* 只有一个候选不叫选择：宁可交给通用出口，也不要画一个必中的按钮。 */
  return out.length >= 2 ? out : [];
}

/** 从提问正文里抠候选答案。抠不出两个以上就返回空数组。 */
export function choicesFromText(text: string): DecisionChoice[] {
  const lines = String(text ?? "").split("\n");
  const listed: string[] = [];
  for (const line of lines) {
    const hit = LIST_LINE.exec(line);
    if (!hit) continue;
    const label = tidy(hit[1] ?? "");
    if (label.length === 0 || label.length > MAX_LABEL) continue;
    listed.push(label);
  }
  if (listed.length >= 2) return pack(listed);

  /* 没有列表，就看这一整句是不是二选一。换行先压平，免得「A 还是」/「B」被拆散。 */
  const flat = tidy(lines.join(" "));
  if (flat.length === 0) return [];
  const parts = flat.split(INLINE_SPLIT).map(tidy).filter((part) => part.length > 0 && part.length <= MAX_LABEL);
  if (parts.length >= 2 && parts.length <= MAX_CHOICES) return pack(parts);
  return [];
}

/**
 * 板上还挂着的那个提问：最后一条 question，且它后面既没有 answer，也没有人自己写的一条。
 *
 * 用 seq 递增地扫，而不是数「question 减 answer」的净额 —— 净额算不出「哪一条」还开着，
 * 而选项框必须挂在具体那一条下面。人审门的提问跳过：它的按钮在另一处。
 */
export function openQuestion(board: readonly BoardEntry[]): BoardEntry | null {
  let pending: BoardEntry | null = null;
  for (const entry of [...board].sort((a, b) => a.seq - b.seq)) {
    if (entry.kind === "question") {
      pending = APPROVAL_QUESTION.test(entry.text) ? null : entry;
      continue;
    }
    if (pending && (entry.kind === "answer" || entry.author.role === "user")) pending = null;
  }
  return pending;
}
