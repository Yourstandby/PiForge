/**
 * 计划事件：把 plan 的两个**时刻**写进黑板，而不是把每一步都写一遍。
 *
 * 为什么只写两个时刻（开始 / 全部收尾）：
 *   - 每一步都写 = 时间线被 「第 3 步 done」刷屏，人反而看不出这轮在干什么；
 *   - 一个时刻都不写 = 兄弟 agent 与子 agent 完全看不见计划，只能猜。
 * 状态仍然只有一份：plan 卡片照旧从消息流折叠（lib/plan-progress.ts），
 * 黑板这里只存「什么时候开的、什么时候收的」这两个不可推导的事实。
 */
import type { BoardEntry } from "../../contract/domains/board.ts";
import { isPlanSettled, type PlanProgress } from "../plan-progress.ts";

/** 计划开始：从「没有计划」变成「有计划」。 */
export const PLAN_OPEN_REF = "plan:open";
/** 计划收尾：所有步骤都进终态（done / dropped）。 */
export const PLAN_SETTLED_REF = "plan:settled";
/** 步数前缀：`steps:<n>`。 */
export const PLAN_STEPS_PREFIX = "steps:";

export type PlanEventKind = "open" | "settled";

export function planEventRefs(kind: PlanEventKind, stepCount: number): string[] {
  return [kind === "open" ? PLAN_OPEN_REF : PLAN_SETTLED_REF, PLAN_STEPS_PREFIX + stepCount];
}

/**
 * 这次调用要不要发事件。
 *
 * 返回 null 表示「什么都不用写」——绝大多数 update 都属于这一类。判定刻意
 * 只看状态迁移，不看内容变化：同一份计划重传一次不该再发一条记录。
 */
export function needsPlanEvent(
  previous: PlanProgress | null,
  next: PlanProgress | null,
): PlanEventKind | null {
  if (!next || next.steps.length === 0) return null;
  const wasSettled = previous ? isPlanSettled(previous) : true;
  const settled = isPlanSettled(next);
  if (previous === null || previous.steps.length === 0) {
    /* 空计划直接落到终态（全是 dropped）时只发 settled，不发 open：
       否则时间线会连着出现「开始」和「收尾」两条，中间什么都没有。 */
    return settled ? "settled" : "open";
  }
  if (!wasSettled && settled) return "settled";
  return null;
}

export interface PlanEvents {
  opened: number;
  settled: number;
  /** 最后一条计划的步数（没有计划时为 null）。 */
  lastSteps: number | null;
  /** 最后一条计划事件落在哪个 seq。 */
  lastSeq: number | null;
}

/** 从黑板上折叠计划事件。宽容读：形状不对的锚点忽略。 */
export function readPlanEvents(entries: readonly BoardEntry[]): PlanEvents {
  const out: PlanEvents = { opened: 0, settled: 0, lastSteps: null, lastSeq: null };
  for (const entry of [...entries].sort((a, b) => a.seq - b.seq)) {
    const refs = entry.refs ?? [];
    const open = refs.some((ref) => ref.trim() === PLAN_OPEN_REF);
    const settled = refs.some((ref) => ref.trim() === PLAN_SETTLED_REF);
    if (!open && !settled) continue;
    if (open) out.opened += 1;
    if (settled) out.settled += 1;
    out.lastSeq = entry.seq;
    const steps = refs.find((ref) => ref.trim().startsWith(PLAN_STEPS_PREFIX));
    if (steps) {
      const count = Number(steps.trim().slice(PLAN_STEPS_PREFIX.length));
      if (Number.isFinite(count) && count >= 0) out.lastSteps = count;
    }
  }
  return out;
}
