/**
 * 计划步骤条：把 plan 的状态压成一行「3/6 · 正在接入进度条」。
 *
 * 为什么单独成文件：这是纯派生（输入只有 PlanProgress + 是否在跑），组件里算它
 * 就会和「阶段条」「已交给谁」三处各自判断"还在不在推进"，迟早互相打架。
 */
import type { PlanProgress } from "../plan-progress.ts";

/** 步骤条上最多画几个点：再多就不是进度条而是刻度尺了。 */
export const PLAN_DOTS_MAX = 8;

/**
 * 超过这个时长没有新的步骤状态、也没人在跑，就标成「停在这一步」。
 *
 * 取 3 分钟而不是 90 秒：一次工具往返（读文件 + 跑测试）在这个项目里常常要 1–2 分钟，
 * 阈值太紧会把「正在认真干活」刷成「卡住」，人就不再信这个标记了。
 */
export const PLAN_STALL_MS = 180_000;

export interface PlanStrip {
  /** 一共几步。 */
  total: number;
  /** 已收尾（done + dropped）：dropped 也是收尾，不算完成但确实不再做。 */
  settled: number;
  /** 做到一半就停住的感觉：有未收尾的步，却没人真的在跑。 */
  stalled: boolean;
  /** 当前在做的步标题；全收尾时为 null。 */
  current: string | null;
}

/**
 * 派生步骤条。没有计划（null / 空）时返回 null —— 不给空计划画一条 0/0。
 *
 * `agentRunning` 与 `quietMs` 共同决定 stalled：有人真的在跑就不是停，
 * 静默超过 PLAN_STALL_MS 才算 —— 卡住要能说出来，否则人只能靠玄学判断。
 */
export function planStrip(
  progress: PlanProgress | null,
  input: { agentRunning: boolean; quietMs?: number; stallMs?: number },
): PlanStrip | null {
  if (!progress || progress.steps.length === 0) return null;
  const settled = progress.done + progress.dropped;
  const open = settled < progress.steps.length;
  const stallMs = input.stallMs ?? PLAN_STALL_MS;
  const stalled = open && !input.agentRunning && (input.quietMs ?? 0) >= stallMs;
  const active = progress.activeIndex >= 0 ? progress.steps[progress.activeIndex] : undefined;
  return {
    total: progress.steps.length,
    settled,
    stalled,
    current: active ? active.title : null,
  };
}
