import test from "node:test";
import assert from "node:assert/strict";
import { resolveSubagentContextBudget } from "./agent-guards.ts";
import {
  CONVERGE_INSTRUCTION,
  budgetLine,
  evaluateBudget,
  overBudgetReport,
  resolveWorkerBudget,
} from "./worker-budget-gate.ts";

test("没设预算就永远放行，不假装有护栏", () => {
  assert.equal(evaluateBudget(999_999, undefined), "ok");
  assert.equal(evaluateBudget(999_999, 0), "ok");
});

test("85% 要求收敛，100% 才停", () => {
  const budget = 100_000;
  assert.equal(evaluateBudget(84_999, budget), "ok");
  assert.equal(evaluateBudget(85_000, budget), "converge");
  assert.equal(evaluateBudget(99_999, budget), "converge");
  assert.equal(evaluateBudget(100_000, budget), "stop");
  assert.equal(evaluateBudget(150_000, budget), "stop");
});

test("脏用量当 0 处理，不因为 NaN 就把 worker 停掉", () => {
  assert.equal(evaluateBudget(Number.NaN, 1_000), "ok");
  assert.equal(evaluateBudget(-5, 1_000), "ok");
});

test("收敛指令说的是收口，不是立即停止", () => {
  assert.match(CONVERGE_INSTRUCTION, /85%/);
  assert.match(CONVERGE_INSTRUCTION, /报告收尾/);
});

/**
 * 默认档不写死数字：它就是 agent-guards 那一个默认值。
 *
 * 以前这里断言 50_000（「200k 窗口的 25%」），而真正在跑的分档早已换成固定的
 * CONTEXT_BREAKER_TOKENS —— 常量从 24k 调到 64k 后，这条测试红着，而线上是对的。
 * 断言「与统一分档一致」才是这条测试要守的不变量。
 */
test("worker 默认沿用统一分档（不另造一套百分比），显式值优先", () => {
  const fallback = resolveSubagentContextBudget().tokens;
  assert.equal(resolveWorkerBudget(), fallback, "没给就沿用 agent-guards 的默认档");
  assert.equal(resolveWorkerBudget(120_000), 120_000);
  assert.equal(resolveWorkerBudget(0), fallback, "0 视为没给");
});

test("超预算报告要能让主 Agent 接手", () => {
  const report = overBudgetReport({ usedTokens: 60_000, budgetTokens: 50_000, lastOutput: "改了 a.ts" });
  assert.match(report, /need_help/);
  assert.match(report, /120%/);
  assert.match(report, /split this task smaller/);
  assert.match(report, /改了 a\.ts/);
});

test("预算行：没预算返回空串，有预算要说清 85/100", () => {
  assert.equal(budgetLine(undefined), "");
  assert.match(budgetLine(50_000), /50000 tokens/);
  assert.match(budgetLine(50_000), /85%/);
});
