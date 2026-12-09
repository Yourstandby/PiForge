import assert from "node:assert/strict";
import test from "node:test";
import type { CollabAgent, CollabStreamItem } from "./model.ts";
import { aggregateUsage, meterByTurn } from "./usage.ts";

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

function toolItem(authorId: string, turn: number, at: number, thinking?: boolean): CollabStreamItem {
  return {
    id: "t:" + authorId + ":" + at,
    at,
    kind: "tool",
    authorId,
    authorName: authorId,
    role: "subagent",
    text: "bash",
    tone: "info",
    turn,
    ...(thinking ? { thought: { thinking: "", turn } } : {}),
  };
}

test("按轮聚合：工具次数与用量分开计，思考行不算工具调用", () => {
  const stream: CollabStreamItem[] = [
    toolItem("a", 1, 10),
    toolItem("a", 1, 11),
    toolItem("a", 1, 12, true), // 思考行：不是一次工具调用
    {
      ...toolItem("a", 1, 13),
      thought: { thinking: "…", turn: 1, tokens: 400, cost: 0.01 },
    },
  ];
  const meter = meterByTurn(stream)["a#1"]!;
  assert.equal(meter.tools, 2, "思考行不该被算成一次工具调用");
  assert.equal(meter.tokens, 400);
  assert.ok(Math.abs(meter.costUsd - 0.01) < 1e-9);
  assert.equal(meter.reported, true);
});

test("轮次跨席位独立编号：Coder 第 2 轮与 QA 第 2 轮不能合成一笔", () => {
  const stream: CollabStreamItem[] = [
    { ...toolItem("coder", 2, 10), thought: { thinking: "", turn: 2, tokens: 100 } },
    { ...toolItem("qa", 2, 20), thought: { thinking: "", turn: 2, tokens: 900 } },
  ];
  const meters = meterByTurn(stream);
  assert.equal(meters["coder#2"]!.tokens, 100);
  assert.equal(meters["qa#2"]!.tokens, 900);
});

test("没有上报的轮次 reported=false：界面据此不印 0", () => {
  const meter = meterByTurn([toolItem("a", 1, 10)])["a#1"]!;
  assert.equal(meter.reported, false);
  assert.equal(meter.tools, 1);
});
