import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import {
  emptyPlan,
  markRunning,
  markVerified,
  newNode,
  recordUsage,
  type ProjectPlan,
} from "./project-plan.ts";
import { DEFAULT_MAX_PARALLEL, decideTick, runFakeLoop, summarizePlan } from "./loop-tick.ts";
import { runVerify } from "./verify-runner.ts";

function planOf(nodes: ProjectPlan["nodes"], patch: Partial<ProjectPlan> = {}): ProjectPlan {
  return { ...emptyPlan({ projectId: "p1", requirement: "r", now: 1 }), nodes, ...patch };
}

test("全绿就是 complete，且 complete 早于预算判定（活干完了不该报超预算）", () => {
  const plan = planOf([{ ...newNode({ taskId: "a" }), status: "verified" }], {
    tokenCap: 1,
    usage: { a: { tokens: 999, usd: 0 } },
  });
  assert.equal(decideTick({ plan }).kind, "complete");
});

test("空计划直接 complete，不会被当成死锁", () => {
  assert.equal(decideTick({ plan: emptyPlan({ projectId: "p1", requirement: "r" }) }).kind, "complete");
});

test("派活遵守并发上限", () => {
  const plan = planOf(["a", "b", "c", "d", "e"].map((taskId) => newNode({ taskId })));
  const decision = decideTick({ plan, maxParallel: 2 });
  assert.equal(decision.kind, "dispatch");
  if (decision.kind !== "dispatch") return;
  assert.deepEqual(decision.nodes, ["a", "b"]);
  assert.equal(DEFAULT_MAX_PARALLEL, 3);
});

test("预算耗尽压过派活：还有活也不派了", () => {
  const plan = planOf([newNode({ taskId: "a" })], { tokenCap: 100, usage: { a: { tokens: 100, usd: 0 } } });
  assert.equal(decideTick({ plan }).kind, "budget-exhausted");
});

test("有活跑着就等，不按轮次砍", () => {
  const plan = markRunning(planOf([newNode({ taskId: "a" })]), ["a"]);
  const decision = decideTick({ plan });
  assert.equal(decision.kind, "wait");
  if (decision.kind !== "wait") return;
  assert.deepEqual(decision.running, ["a"]);
});

test("死锁：没有可派、没有在跑、还有没终结的节点", () => {
  const plan = planOf([
    { ...newNode({ taskId: "a" }), status: "blocked", blockedReason: "判据写错了" },
    newNode({ taskId: "b", dependsOn: ["a"] }),
  ]);
  const decision = decideTick({ plan, splitEnabled: false });
  assert.equal(decision.kind, "stalled");
  if (decision.kind !== "stalled") return;
  assert.deepEqual(decision.pending, ["b"]);
  assert.deepEqual(decision.blockedBy, ["a"]);
});

test("blocked 且能拆时先拆，不急着喊死锁", () => {
  const plan = planOf([
    { ...newNode({ taskId: "a" }), status: "blocked" },
    newNode({ taskId: "b", dependsOn: ["a"] }),
  ]);
  assert.equal(decideTick({ plan }).kind, "split");
});

test("假任务闭环：全绿跑到 complete", async () => {
  const result = await runFakeLoop({
    plan: emptyPlan({ projectId: "p1", requirement: "r", taskIds: ["a", "b"], now: 1 }),
    verifyPass: () => true,
  });
  assert.equal(result.outcome, "complete");
  assert.equal(result.plan.nodes.every((node) => node.status === "verified"), true);
  assert.equal(summarizePlan(result.plan).verified, 2);
});

test("假任务闭环：第二次才过也能收敛", async () => {
  const result = await runFakeLoop({
    plan: emptyPlan({ projectId: "p1", requirement: "r", taskIds: ["a"], now: 1 }),
    verifyPass: (node) => node.attempt >= 2,
  });
  assert.equal(result.outcome, "complete");
  assert.equal(result.plan.nodes[0]?.attempt, 2);
  assert.equal(result.plan.nodes[0]?.status, "verified");
});

test("假任务闭环：一直同一个错 -> blocked -> 拆一次 -> 子任务过了就继续", async () => {
  const result = await runFakeLoop({
    plan: emptyPlan({ projectId: "p1", requirement: "r", taskIds: ["a"], now: 1 }),
    verifyPass: (node) => node.taskId !== "a",
    split: (node) => (node.taskId === "a" ? [{ taskId: "a1" }, { taskId: "a2" }] : null),
  });
  assert.equal(result.outcome, "complete");
  const byId = new Map(result.plan.nodes.map((node) => [node.taskId, node]));
  assert.deepEqual(byId.get("a")?.splitInto, ["a1", "a2"]);
  assert.equal(byId.get("a1")?.status, "verified");
  assert.equal(byId.get("a2")?.status, "verified");
  assert.ok(result.trace.some((entry) => entry.decision === "split"));
});

test("假任务闭环：拆了还是不行就停在 stalled，绝不递归再拆", async () => {
  const result = await runFakeLoop({
    plan: emptyPlan({ projectId: "p1", requirement: "r", taskIds: ["a"], now: 1 }),
    verifyPass: () => false,
    split: (node) =>
      node.splitFrom === null ? [{ taskId: `${node.taskId}1` }, { taskId: `${node.taskId}2` }] : null,
  });
  assert.equal(result.outcome, "stalled");
  // a + a1 + a2：只有一层，没有 a11/a12 这种孙子节点
  assert.equal(result.plan.nodes.length, 3);
  assert.equal(result.plan.nodes.filter((node) => node.splitInto.length > 0).length, 1);
});

test("假任务闭环：token 硬顶会刹住无限重试", async () => {
  const result = await runFakeLoop({
    plan: { ...emptyPlan({ projectId: "p1", requirement: "r", taskIds: ["a"], now: 1 }), tokenCap: 1_500 },
    verifyPass: () => false,
    // 指纹每次不同，绕开「相同失败」那条刹车，逼出 token 硬顶
    fingerprint: (node) => `fp-${node.attempt}`,
    tokensPerTask: 1_000,
    split: () => null,
  });
  assert.equal(result.outcome, "budget-exhausted");
  assert.ok(summarizePlan(result.plan).tokens >= 1_500);
  assert.equal(result.plan.nodes[0]?.status, "pending", "是被预算刹住，不是被 attempt 判死");
});

test("假任务闭环：并发上限让 5 个任务分 3 轮跑完", async () => {
  const result = await runFakeLoop({
    plan: emptyPlan({ projectId: "p1", requirement: "r", taskIds: ["a", "b", "c", "d", "e"], now: 1 }),
    verifyPass: () => true,
    maxParallel: 2,
  });
  assert.equal(result.outcome, "complete");
  assert.equal(result.trace.filter((entry) => entry.decision === "dispatch").length, 5);
});

test("用量累加进计划，summarizePlan 能报出来", () => {
  let plan = emptyPlan({ projectId: "p1", requirement: "r", taskIds: ["a"], now: 1 });
  plan = recordUsage(markVerified(markRunning(plan, ["a"]), "a"), "a", { tokens: 42 });
  const summary = summarizePlan(plan);
  assert.equal(summary.tokens, 42);
  assert.equal(summary.verified, 1);
});

// ---------------------------------------------------------------------------
// 端到端：真命令签发 done
// ---------------------------------------------------------------------------

const GREEN_TARGET = "agent-host/verify-policy.test.ts";
const hasGreenTarget = existsSync(GREEN_TARGET);

test("端到端：真跑一条白名单命令，绿了就签发 done", { skip: !hasGreenTarget }, async () => {
  const result = await runFakeLoop({
    plan: emptyPlan({ projectId: "p1", requirement: "r", taskIds: ["real"], now: 1 }),
    verifyOnce: async () => {
      const verdict = await runVerify([`node --test ${GREEN_TARGET}`], { cwd: process.cwd() });
      return { ok: verdict.ok, fingerprint: verdict.fingerprint };
    },
    tokensPerTask: 10,
    maxTicks: 5,
  });
  assert.equal(result.outcome, "complete");
  assert.equal(result.plan.nodes[0]?.status, "verified");
  assert.equal(result.plan.nodes[0]?.attempt, 1);
});

test("端到端：真命令一直红 -> 相同指纹 -> blocked -> 拆不动就 stalled", { skip: !hasGreenTarget }, async () => {
  const result = await runFakeLoop({
    plan: emptyPlan({ projectId: "p1", requirement: "r", taskIds: ["real"], now: 1 }),
    verifyOnce: async () => {
      const verdict = await runVerify(["node --test agent-host/__nope_not_here__.test.ts"], {
        cwd: process.cwd(),
      });
      return { ok: verdict.ok, fingerprint: verdict.fingerprint };
    },
    maxTicks: 8,
  });
  assert.equal(result.outcome, "stalled");
  assert.equal(result.plan.nodes[0]?.status, "blocked");
  assert.ok((result.plan.nodes[0]?.blockedReason ?? "").length > 0);
});
