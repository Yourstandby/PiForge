import assert from "node:assert/strict";
import test from "node:test";
import type { CollabAgent, CollabStreamItem } from "./model.ts";
import { aggregateUsage } from "./usage.ts";

function thought(
  authorId: string,
  turn: number,
  at: number,
  usage: { tokens?: number; cost?: number } | null,
  authorName = authorId,
): CollabStreamItem {
  return {
    id: "think:" + authorId + ":" + at + ":" + turn,
    at,
    kind: "tool",
    authorId,
    authorName,
    role: "subagent",
    text: "思考过程",
    tone: "info",
    ...(usage
      ? {
          thought: {
            thinking: "…",
            turn,
            ...(typeof usage.tokens === "number" ? { tokens: usage.tokens } : {}),
            ...(typeof usage.cost === "number" ? { cost: usage.cost } : {}),
          },
        }
      : {}),
  };
}

test("没上报就不造数字：reported=false，也不产生逐轮行", () => {
  const summary = aggregateUsage([thought("a", 1, 10, null)]);
  assert.equal(summary.reported, false);
  assert.equal(summary.total.reported, false);
  assert.equal(summary.total.tokens, 0);
  assert.equal(summary.turns.length, 0);
});

test("本会话合计 = 主 Agent + 全部席位；主 Agent 不进席位表", () => {
  const summary = aggregateUsage([
    thought("session:s1", 1, 10, { tokens: 1000, cost: 0.1 }),
    thought("a", 1, 20, { tokens: 200, cost: 0.02 }),
    thought("b", 1, 30, { tokens: 100, cost: 0.01 }),
  ]);
  assert.equal(summary.parent.tokens, 1000);
  assert.ok(Math.abs(summary.parent.costUsd - 0.1) < 1e-9);
  assert.equal(summary.total.tokens, 1300);
  assert.ok(Math.abs(summary.total.costUsd - 0.13) < 1e-9);
  /* 席位表里只有两个真人席位：把主 Agent 混进去，「3 个席位」就会读成 3 个人。 */
  assert.deepEqual(Object.keys(summary.bySeat).sort(), ["a", "b"]);
  assert.equal(summary.turns.filter((row) => row.isParent).length, 1);
});

test("只有主 Agent 花过钱也算有账（否则整条用量条会被隐藏）", () => {
  const summary = aggregateUsage([thought("session:s1", 1, 10, { tokens: 800, cost: 0.08 })]);
  assert.equal(summary.reported, true);
  assert.equal(summary.total.tokens, 800);
  assert.equal(Object.keys(summary.bySeat).length, 0);
});

test("按席位与总量累加；逐轮按最近在前排序", () => {
  const summary = aggregateUsage([
    thought("a", 1, 10, { tokens: 100, cost: 0.01 }),
    thought("a", 2, 20, { tokens: 200, cost: 0.02 }),
    thought("b", 1, 30, { tokens: 50, cost: 0.005 }),
  ]);
  assert.equal(summary.total.tokens, 350);
  assert.ok(Math.abs(summary.total.costUsd - 0.035) < 1e-9);
  assert.equal(summary.bySeat.a!.tokens, 300);
  assert.equal(summary.bySeat.b!.tokens, 50);
  assert.deepEqual(
    summary.turns.map((row) => row.at),
    [30, 20, 10],
  );
});

test("同一席位同一轮落多条只取最后一条，不当两次相加", () => {
  const summary = aggregateUsage([
    thought("a", 1, 10, { tokens: 100, cost: 0.01 }),
    thought("a", 1, 15, { tokens: 40, cost: 0.004 }),
  ]);
  assert.equal(summary.total.tokens, 40);
  assert.equal(summary.turns.length, 1);
});

test("只有 tokens 没 cost 也算上报；两者都缺才跳过", () => {
  const summary = aggregateUsage([
    thought("a", 1, 10, { tokens: 80 }),
    thought("a", 2, 20, {}),
  ]);
  assert.equal(summary.total.tokens, 80);
  assert.equal(summary.total.costUsd, 0);
  assert.equal(summary.turns.length, 1);
});

test("席位改名用最新名字；占位席位不进名字表", () => {
  const agents = [
    { id: "a", name: "Coder", placeholder: false },
    { id: "ghost", name: "Ghost", placeholder: true },
  ] as unknown as CollabAgent[];
  const summary = aggregateUsage([thought("a", 1, 10, { tokens: 5 }, "旧名")], agents);
  assert.equal(summary.turns[0]!.agentName, "Coder");
});

test("负数与 NaN 不会污染账单", () => {
  const summary = aggregateUsage([
    thought("a", 1, 10, { tokens: -10, cost: Number.NaN }),
    thought("a", 2, 20, { tokens: 30 }),
  ]);
  assert.equal(summary.total.tokens, 30);
  assert.ok(summary.total.costUsd >= 0);
});
