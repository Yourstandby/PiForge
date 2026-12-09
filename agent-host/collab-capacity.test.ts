/**
 * 派生配额：三条硬上限各自生效，且真的接在派生入口上。
 *
 * 为什么钉住：这里一旦松掉，套娃与超额会以「模型说要更多人手」的形式重新长回来，
 * 而那时没人会觉得是权限问题 —— 只会觉得"协作模式怎么这么贵"。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DELEGATION_BUDGET_SHARE,
  MAX_CHILDREN_PER_AGENT,
  MAX_CHILDREN_PER_SEAT,
  MAX_DELEGATION_DEPTH,
  checkDelegationCapacity,
  maxChildrenForDepth,
} from "./collab-capacity.ts";

const read = (rel: string) => readFileSync(join(process.cwd(), rel), "utf8");

test("主 Agent 在额度内派活：直接放行，不需要谁批", () => {
  assert.deepEqual(checkDelegationCapacity({ depth: 0, siblings: 0 }), { ok: true });
});

test("深度封顶：席位再往下派一律拒", () => {
  const verdict = checkDelegationCapacity({ depth: MAX_DELEGATION_DEPTH, siblings: 0 });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, "depth");
  assert.match(verdict.detail ?? "", /Depth limit/);
});

test("扇出封顶：主 Agent 4 个并发，席位只有 1 个", () => {
  /* 主 Agent 的 4 与 spawn_agent 文档里"2–4 并行"一致，紧了会直接把现有用法打红。 */
  assert.equal(maxChildrenForDepth(0), MAX_CHILDREN_PER_AGENT);
  assert.equal(maxChildrenForDepth(1), MAX_CHILDREN_PER_SEAT);
  assert.deepEqual(checkDelegationCapacity({ depth: 0, siblings: MAX_CHILDREN_PER_AGENT - 1 }), { ok: true });
  const verdict = checkDelegationCapacity({ depth: 0, siblings: MAX_CHILDREN_PER_AGENT });
  assert.equal(verdict.reason, "fanout");
  /* 下一个名额要等前一个结束，不能靠重试撞运气。 */
  assert.match(verdict.detail ?? "", /at most 4 running sub-agents/);

  const seat = checkDelegationCapacity({ depth: 1, siblings: 1 });
  assert.equal(seat.reason, "fanout", "席位已经有一个在跑，就排第二个");
});

test("预算分成：下游不得超过申请方预算的 20%", () => {
  const parentBudget = 100_000;
  const ceiling = Math.floor(parentBudget * DELEGATION_BUDGET_SHARE);
  assert.deepEqual(
    checkDelegationCapacity({ depth: 0, siblings: 0, requestedBudget: ceiling, parentBudget }),
    { ok: true },
  );
  const verdict = checkDelegationCapacity({ depth: 0, siblings: 0, requestedBudget: ceiling + 1, parentBudget });
  assert.equal(verdict.reason, "budget");
  assert.match(verdict.detail ?? "", /20%/);
});

test("拿不到预算数字时不判这一条：缺数据不该变成拒绝", () => {
  assert.deepEqual(checkDelegationCapacity({ depth: 0, siblings: 0, requestedBudget: 999_999 }), { ok: true });
});

test("闸门接在派生入口上：spawnSubagent 真的在数深度与扇出", () => {
  const subagents = read("agent-host/subagents.ts");
  assert.ok(subagents.includes("checkDelegationCapacity({"), "派生入口必须调用配额判定");
  assert.ok(subagents.includes("depth: depthOf(input.parentSessionId)"), "深度要按父会话算");
  assert.ok(subagents.includes("siblings: childrenOf(input.parentSessionId)"), "扇出要按父会话已派出的数量算");
  assert.ok(
    subagents.includes('record.view.parentSessionId === parentSessionId && record.view.status === "running"'),
    "只数在跑的下游：跑完的不该继续占名额",
  );
  assert.ok(subagents.includes("if (!capacity.ok) {"), "拒绝分支要能留痕，不再是一句话抛出");
  assert.ok(
    subagents.includes('throw new SubagentError(capacity.detail ?? "Delegation capacity exceeded");'),
    "拒绝了仍要抛给调用方，不能静默",
  );
  assert.ok(subagents.includes('refs: ["quota:denied", "reason:" + (capacity.reason ?? "unknown")]'), "拒绝要写进黑板，界面才看得见");
});
