/**
 * worker 的上下文预算闸门。
 *
 * worker 跑的是整条 loop 里最重的活，却原本一行护栏都没有：读一份大文件
 * 跟子 agent 一样塞满窗口，只是它撞墙时没人看见。这里给两级判断——
 * 85% 要求收敛（先写结论再补细节），100% 强制停止并交出可交接的报告。
 *
 * 阈值集中在这里，worker 只做接线，方便单测。
 */
import { resolveSubagentBudget } from "./subagent-budget.ts";

/** 到这个比例就不再让它开新战线。 */
export const CONVERGE_RATIO = 0.85;

export type BudgetVerdict = "ok" | "converge" | "stop";

/**
 * 纯函数：按已用 / 预算给出这一轮该怎么办。
 * 没设预算（0 或 undefined）时永远 ok —— 不给护栏，也不假装有。
 */
export function evaluateBudget(usedTokens: number, budgetTokens: number | undefined): BudgetVerdict {
  if (!budgetTokens || budgetTokens <= 0) return "ok";
  const used = Number.isFinite(usedTokens) ? Math.max(0, usedTokens) : 0;
  if (used >= budgetTokens) return "stop";
  if (used >= budgetTokens * CONVERGE_RATIO) return "converge";
  return "ok";
}

/** 85% 时插进去的一句话：要它收口，不是要它停。 */
export const CONVERGE_INSTRUCTION =
  "上下文预算已用掉 85% 以上。现在停止读新文件、停止新探索：把已完成的改动写清楚，" +
  "把未完成项和风险列出来，然后用一段简洁报告收尾。细节可以留给后续任务。";

/**
 * worker 的预算：派活方显式给了就用，没给就沿用 agent-guards 的统一默认档
 * （CONTEXT_BREAKER_TOKENS，PIFORGE_SUBAGENT_CONTEXT_TOKENS 可覆盖）。
 *
 * 这里曾经写死「窗口的 25%」，另一处又按固定 token 数走 —— 两套分档各自演进，
 * 默认值一改就只剩一处是对的。决策统一走 resolveSubagentBudget，别在这里另造一套。
 */
export function resolveWorkerBudget(explicitTokens?: number): number {
  return resolveSubagentBudget(
    explicitTokens && explicitTokens > 0 ? { explicitTokens } : {},
  ).tokens;
}

/**
 * 写进 worker prompt 的预算行。没有预算就返回空串（调用方会 filter 掉），
 * 而不是写一句「无限制」——那会被模型当成可以随便读。
 */
export function budgetLine(budgetTokens?: number): string {
  if (!budgetTokens || budgetTokens <= 0) return "";
  return (
    `Context budget: ${budgetTokens} tokens for this task. At 85% you will be asked to wrap up; ` +
    "at 100% the worker is stopped. Write conclusions before details, and prefer offset/limit reads over reading whole files."
  );
}

export interface OverBudgetReportInput {
  usedTokens: number;
  budgetTokens: number;
  /** worker 在被打断前最后的输出，通常是半成品，但比空手强。 */
  lastOutput?: string;
}

/** 强制停止时的交接报告：主 Agent 只读这一段，所以要说清「做到哪、还差什么」。 */
export function overBudgetReport(input: OverBudgetReportInput): string {
  const pct = input.budgetTokens > 0 ? Math.round((input.usedTokens / input.budgetTokens) * 100) : 100;
  const lines = [
    "need_help: context budget exhausted.",
    `Used ${input.usedTokens} / ${input.budgetTokens} tokens (${pct}%). The worker was stopped instead of producing an unverified guess.`,
    "Next step for the parent agent: split this task smaller, or give an explicit contextBudgetTokens with a narrower file scope.",
  ];
  const tail = (input.lastOutput ?? "").trim();
  if (tail) lines.push("", "Last output before stopping:", tail.slice(-800));
  return lines.join("\n");
}
