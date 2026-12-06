import test from "node:test";
import assert from "node:assert/strict";
import { emptyPlan } from "./project-plan.ts";
import { LOOP_GUIDELINES, LOOP_RUN_TOOL_NAME, desktopLoopInlineExtension, summarizeLoopResult } from "./desktop-loop-extension.ts";

test("暴露工厂与固定名字", () => {
  const ext = desktopLoopInlineExtension();
  assert.equal(ext.name, "desktop-loop");
  assert.equal("factory" in ext && typeof ext.factory, "function");
  assert.equal(LOOP_RUN_TOOL_NAME, "loop_run");
});

test("提示词里必须写明默认 dryRun，否则模型会直接真跑", () => {
  const joined = LOOP_GUIDELINES.join("\n");
  assert.match(joined, /dryRun: true/);
  assert.match(joined, /不碰当前分支/);
});

test("summarizeLoopResult 压缩 dryRun 的 trace", () => {
  const plan = emptyPlan({ projectId: "p1", requirement: "r", taskIds: ["a"], now: 1 });
  const summary = summarizeLoopResult({
    plan,
    ticks: 2,
    outcome: "complete",
    trace: [
      { tick: 1, decision: "dispatch", detail: "a attempt#1 verified" },
      { tick: 2, decision: "complete", detail: "1/1 verified" },
    ],
  });
  assert.equal(summary.outcome, "complete");
  assert.equal(summary.ticks, 2);
  assert.equal(summary.total, 1);
  assert.equal(summary.trace.length, 2);
  assert.match(summary.trace[0] ?? "", /^#1 dispatch/);
  assert.match(summary.detail, /dryRun/);
});

test("summarizeLoopResult 处理事件流版本（真跑）", () => {
  const plan = emptyPlan({ projectId: "p1", requirement: "r", taskIds: ["a"], now: 1 });
  const summary = summarizeLoopResult({
    plan,
    ticks: 3,
    outcome: "stalled",
    detail: "死锁：a blocked",
    events: [
      { type: "recovered", taskId: "a", crashes: 1, blocked: false },
      { type: "stop", decision: "stalled", detail: "blocked" },
    ],
    summary: { total: 1, verified: 0, pending: 1, running: 0, blocked: 1, split: 0, tokens: 7, usd: 0 },
  });
  assert.equal(summary.outcome, "stalled");
  assert.equal(summary.detail, "死锁：a blocked");
  assert.equal(summary.tokens, 7);
  assert.match(summary.trace[0] ?? "", /^recovered a/);
});

test("没有计划时摘要不炸（plan 为 null）", () => {
  const summary = summarizeLoopResult({
    plan: null,
    ticks: 0,
    outcome: "no-plan",
    detail: "没有 project.json",
    events: [],
    summary: { total: 0, verified: 0, pending: 0, running: 0, blocked: 0, split: 0, tokens: 0, usd: 0 },
  });
  assert.equal(summary.total, 0);
  assert.equal(summary.outcome, "no-plan");
});
