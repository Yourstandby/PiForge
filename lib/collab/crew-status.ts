/**
 * worker 状态行协议 —— 让「它在干什么」有一份廉价的、机器可读的答案。
 *
 * 内化来源：firstmate 的 state/<id>.status 协议（AGENTS.md §2 与 bin/fm-classify-lib.sh），
 * MIT License, Copyright (c) 2026 Kun Chen（见 docs/THIRD-PARTY-NOTICES.md）。
 * 搬的是**约定与归并规则**，不是代码。
 *
 * 两条原则，缺一条这套东西就会退化成噪音：
 *   1. **状态行是事件，不是真相**。`done:` 之后又冒出 `working:` 说明它又干起来了；
 *      `paused: ... until <ISO>` 到期后就不该再算"在等"。当前态必须由一串事件**归并**得出，
 *      任何"读最后一行就对"的做法都会把过期的等待当成还在等。
 *   2. **只记 supervisor 能动作的事**。状态行不是进度日志 —— `working: 我在看文件` 这种
 *      除了烧上下文没有用途。该写的是"要拍板 / 被挡住 / 停了 / 完了"。
 *
 * 为什么 PiForge 需要它：黑板上的每一条都要进上下文（贵），而"它还活着吗、在等什么"
 * 这种问题每轮都会问。状态行是这条通道的廉价版：一行前缀 + 一句话，归并交给纯函数。
 */

import { parseDecisionKey } from "./decision-key.ts";

export const CREW_STATUS_STATES = [
  "working",
  "needs-decision",
  "blocked",
  "paused",
  "done",
  "failed",
  "resolved",
] as const;
export type CrewStatusState = (typeof CREW_STATUS_STATES)[number];

export interface CrewStatusEvent {
  /** 在日志里的行号（1-based）：报错与定位要用它，不能只说"某一行"。 */
  line: number;
  state: CrewStatusState;
  /** 决策 key（needs-decision 常见），没有就是 null。 */
  key: string | null;
  text: string;
  /** paused 的截止时间（epoch ms）；其它状态恒为 null。 */
  until: number | null;
}

const STATUS_LINE = /^\s*(working|needs-decision|blocked|paused|done|failed|resolved)\s*:\s*(.*)$/i;
/* key 的解析与决策 key 共用一份实现：两处各写一条正则会慢慢漂成两套语义。 */
/**
 * 截止时间：ISO 8601，`Z` 或带时区偏移（`+08:00`）都认。
 *
 * 只认 `Z` 会把"until 2026-01-02T11:04:05+08:00"整条丢掉，而那是人最容易写出来的形式
 * （本地时间 + 偏移）。丢掉之后 paused 就不再算"在等"，于是本该死的等待变成了一次假唤醒。
 */
const UNTIL_MARKER = /\buntil\s+(\d{4}-\d{2}-\d{2}T[0-9:.]+(?:Z|[+-]\d{2}:\d{2}))/i;

/**
 * 解析一行状态行。
 *
 * 认不出的行返回 null，调用方**跳过**它而不是报错：同一份输出里混着普通进度文字是常态，
 * 一条不认识的行走不到"整段失效"那么严重。
 */
export function parseStatusLine(raw: string, line = 1): CrewStatusEvent | null {
  const hit = STATUS_LINE.exec(String(raw ?? ""));
  if (!hit) return null;
  const state = hit[1].toLowerCase() as CrewStatusState;
  const body = (hit[2] ?? "").trim();
  const key = parseDecisionKey(body);
  let until: number | null = null;
  if (state === "paused") {
    const stamp = UNTIL_MARKER.exec(body)?.[1];
    if (stamp) {
      const parsed = Date.parse(stamp);
      if (Number.isFinite(parsed)) until = parsed;
    }
  }
  return { line, state, key, text: body, until };
}

/** 解析整份日志。空行与不认识的行直接跳过。 */
export function parseStatusLog(text: string | undefined | null): CrewStatusEvent[] {
  const lines = String(text ?? "").split(/\r?\n/);
  const events: CrewStatusEvent[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const event = parseStatusLine(lines[i], i + 1);
    if (event) events.push(event);
  }
  return events;
}

export interface CrewCurrentState {
  state: CrewStatusState | "unknown";
  text: string;
  key: string | null;
  /** 当前态来自第几行：报告里要能指回原话。 */
  sinceLine: number;
  /** 当前态已经收尾（done / failed / resolved）。 */
  settled: boolean;
  /** paused 的期限已过：声明失效，按 unknown 处理（不再算"在等"）。 */
  expired: boolean;
}

/**
 * 归并出「现在到底什么状态」。
 *
 * 规则只有三条，刻意保持少：多一条就没人能预测结果。
 *   1. 没有事件 → unknown（不是 working：不知道就是不知道）；
 *   2. 最后一条事件就是当前态（新事件覆盖旧事件，包括 done 之后又 working）；
 *   3. paused 且期限已过 → 声明失效，返回 unknown + expired，调用方按"没在等"处理。
 */
export function reconcileCrewState(events: readonly CrewStatusEvent[], now: number): CrewCurrentState {
  if (events.length === 0) {
    return { state: "unknown", text: "", key: null, sinceLine: 0, settled: false, expired: false };
  }
  const last = events[events.length - 1]!;
  if (last.state === "paused" && last.until !== null && last.until <= now) {
    return { state: "unknown", text: last.text, key: last.key, sinceLine: last.line, settled: false, expired: true };
  }
  const settled = last.state === "done" || last.state === "failed" || last.state === "resolved";
  return { state: last.state, text: last.text, key: last.key, sinceLine: last.line, settled, expired: false };
}

/**
 * 从「所有 worker 的状态行」里挑出这一位的那条。
 *
 * 优先 id 精确匹配；其次按名字 slug —— 状态行文件是人手写的，常写名字而不是 uuid。
 * 都匹配不上就返回 **null**，绝不回落到聚合日志 `*`：那会让同一条状态同时挂在每一张
 * 席位卡上，而"所有人都是 blocked"这种假象比没有状态更坏。聚合日志留给顶栏的全局一句。
 */
export function crewStateFor(
  states: Record<string, CrewCurrentState>,
  agent: { id: string; name?: string | null },
): CrewCurrentState | null {
  const exact = states[agent.id];
  if (exact) return exact;
  const slug = String(agent.name ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (slug && states[slug]) return states[slug];
  return null;
}

/**
 * 状态行该落成哪种黑板记录。
 *
 * 这是「状态行是唤醒事件」在 PiForge 里的最小落地：needs-decision 带 key 才写成 question
 * （会进未决统计、会催人），其它一律 note —— 宁可少一条 question，也不要拿一堆
 * "working" 去占人的待办列表。
 */
export function statusLineKind(hint: CrewStatusEvent | null): "question" | "answer" | "note" {
  if (!hint) return "note";
  if (hint.state === "needs-decision") return hint.key ? "question" : "note";
  if (hint.state === "blocked") return "question";
  if (hint.state === "done" || hint.state === "failed" || hint.state === "resolved") return "answer";
  return "note";
}
