import test from "node:test";
import assert from "node:assert/strict";
import { emptyPlan, newNode, type ProjectPlan } from "./project-plan.ts";
import type { TaskContractSummary } from "./loop-driver.ts";
import { formatPreflight, preflightPlan } from "./plan-preflight.ts";

const GOOD_CONTRACT: TaskContractSummary = {
  ok: true,
  brief: "[w1] 改 lib/render",
  commands: ["npx tsc --noEmit"],
  sliceCount: 1,
};

function planOf(nodes: ProjectPlan["nodes"], patch: Partial<ProjectPlan> = {}): ProjectPlan {
  return { ...emptyPlan({ projectId: "p1", requirement: "r", now: 1 }), nodes, ...patch };
}

function preflight(plan: ProjectPlan, contract: TaskContractSummary = GOOD_CONTRACT) {
  return preflightPlan(plan, { cwd: "/repo", loadContract: () => contract });
}

test("空计划：直接说清 loop 会立刻 complete 什么都不做", () => {
  const result = preflight(planOf([]));
  assert.equal(result.ok, false);
  assert.equal(result.issues[0]?.code, "E_PLAN_EMPTY");
});

test("契约缺失是错误，不是等到第 N 个 tick 才变 stalled", () => {
  const result = preflight(planOf([newNode({ taskId: "a" })]), {
    ok: false,
    code: "E_CONTRACT_MISSING",
    reason: "没有契约",
  });
  assert.equal(result.ok, false);
  assert.equal(result.issues[0]?.code, "E_CONTRACT_MISSING");
  assert.equal(result.issues[0]?.taskId, "a");
});

test("验收命令不能自动跑 -> 错误，并把命令原样带出来", () => {
  const result = preflight(planOf([newNode({ taskId: "a" })]), {
    ok: true,
    brief: "x",
    commands: ["npm run dev"],
    sliceCount: 1,
  });
  assert.equal(result.ok, false);
  assert.equal(result.issues[0]?.code, "E_INTERACTIVE");
  assert.match(result.issues[0]?.message ?? "", /npm run dev/);
});

test("brief 全空只是提醒，不挡开跑", () => {
  const result = preflight(planOf([newNode({ taskId: "a" })]), {
    ok: true,
    brief: "",
    commands: ["npx tsc --noEmit"],
    sliceCount: 1,
  });
  assert.equal(result.ok, true);
  assert.equal(result.issues[0]?.code, "E_BRIEF_EMPTY");
  assert.equal(result.issues[0]?.severity, "warning");
});

test("integrationVerify 用会挂住的命令 -> 错误（这里只允许 --full，不允许 dev）", () => {
  const result = preflight(planOf([newNode({ taskId: "a" })], { integrationVerify: ["npm run dev"] }));
  assert.equal(result.ok, false);
  assert.ok(result.issues.some((item) => item.code === "E_INTERACTIVE" && item.taskId === null));
});

test("integrationVerify 允许 --full：这是唯一允许全量的地方", () => {
  const result = preflight(planOf([newNode({ taskId: "a" })], { integrationVerify: ["npm run verify -- --full"] }));
  assert.equal(result.ok, true);
  assert.deepEqual(result.issues, []);
});

test("依赖 blocked 的任务：提醒但不挡（拆分能解锁）", () => {
  const result = preflight(
    planOf([
      { ...newNode({ taskId: "a" }), status: "blocked" },
      newNode({ taskId: "b", dependsOn: ["a"] }),
    ]),
  );
  assert.equal(result.ok, true);
  const warning = result.issues.find((item) => item.code === "W_BLOCKED_DEPENDENCY");
  assert.ok(warning);
  assert.equal(warning?.severity, "warning");
});

test("全绿：能跑，并报出可派任务数", () => {
  const result = preflight(
    planOf([newNode({ taskId: "a" }), newNode({ taskId: "b" }), newNode({ taskId: "c", dependsOn: ["a"] })]),
  );
  assert.equal(result.ok, true);
  assert.equal(result.readyCount, 2, "c 要等 a 绿了才可派");
  assert.equal(result.openCount, 3);
});

test("formatPreflight 汇总错误与提醒，没有 issue 时返回空串", () => {
  assert.equal(formatPreflight({ ok: true, issues: [], readyCount: 1, openCount: 1 }), "");
  const text = formatPreflight({
    ok: false,
    readyCount: 0,
    openCount: 2,
    issues: [
      { code: "E_CONTRACT_MISSING", severity: "error", taskId: "a", message: "没有契约" },
      { code: "E_BRIEF_EMPTY", severity: "warning", taskId: "b", message: "没写 brief" },
    ],
  });
  assert.match(text, /1 个错误、1 个提醒/);
  assert.match(text, /0\/2 个任务可派/);
  assert.match(text, /\[错误\] E_CONTRACT_MISSING/);
  assert.match(text, /\[注意\] E_BRIEF_EMPTY/);
});
