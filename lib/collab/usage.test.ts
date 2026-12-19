import assert from "node:assert/strict";
import test from "node:test";
import type { CollabAgent, CollabStreamItem } from "./model.ts";
import { meterFromRounds, aggregateUsage, meterByTurn, meterForItems } from "./usage.ts";

function thought(
  authorId: string,
  turn: number,
  at: number,
  usage: { tokens?: number; cost?: number; costCurrency?: "USD" | "CNY" } | null,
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
            ...(typeof usage.cost === "number"
              ? { cost: usage.cost, ...(usage.costCurrency ? { costCurrency: usage.costCurrency } : {}) }
              : {}),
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

test("日志轮次补账：按时间窗左闭右开，at=0 的记录不认领", () => {
  const rounds = [
    { at: 100, tokens: 10, costUsd: 0.001, toolCalls: 1 },
    { at: 200, tokens: 20, costUsd: 0.002, toolCalls: 2 },
    { at: 300, tokens: 40, costUsd: 0.004, toolCalls: 0 },
    { at: 0, tokens: 999, costUsd: 9, toolCalls: 9 },
  ];
  const meter = meterFromRounds(rounds, 100, 300)!;
  assert.equal(meter.tokens, 30);
  assert.equal(meter.tools, 3);
  assert.ok(Math.abs(meter.costUsd - 0.003) < 1e-9);
  assert.equal(meter.estimated, true);
  assert.equal(meter.reported, true);

  /* 右开：300 那一轮属于下一段，不许在这段再算一次（双计费）。 */
  assert.equal(meterFromRounds(rounds, 300, 400)!.tokens, 40);
});

test("时间窗里没有轮次就返回 null：不造一个全 0 的「≈ 0」", () => {
  assert.equal(meterFromRounds([{ at: 100, tokens: 1, costUsd: 0.1, toolCalls: 1 }], 500, 900), null);
  assert.equal(meterFromRounds([], 0), null);
});

test("缓存/实际拆分：逐轮累加，总数不被拆分改变", () => {
  const rounds = [
    { at: 100, tokens: 120, costUsd: 0.001, toolCalls: 1, cacheTokens: 100, realTokens: 20 },
    { at: 200, tokens: 120, costUsd: 0.001, toolCalls: 1, cacheTokens: 100, realTokens: 20 },
  ];
  const meter = meterFromRounds(rounds, 0, 300)!;
  assert.equal(meter.cacheTokens, 200);
  assert.equal(meter.realTokens, 40);
  /* 总数还是原来那个：拆分只给展示用，不参与 tokens 累加。 */
  assert.equal(meter.tokens, 240);
  /* 拆出来的两段加起来不超总数（这里正好相等：每轮 cache+real = tokens）。 */
  assert.equal((meter.cacheTokens as number) + (meter.realTokens as number), meter.tokens);
});

test("缓存/实际拆分：老日志没有这两个字段就不拆（保持 undefined，界面退回只印总数）", () => {
  const rounds = [{ at: 100, tokens: 40, costUsd: 0.002, toolCalls: 1 }];
  const meter = meterFromRounds(rounds, 0, 300)!;
  assert.equal(meter.cacheTokens, undefined);
  assert.equal(meter.realTokens, undefined);
  assert.equal(meter.tokens, 40);
});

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

test("按段聚合：没有 turn 的黑板记录也能带上同段的账", () => {
  /* 这是「界面上一条都不显示」的真因：board 记录没有 turn，按 turn 查永远查不到。
     按段聚合后，它跟着同段里的工具行一起算出账。 */
  const boardRow: CollabStreamItem = {
    id: "b1",
    at: 5,
    kind: "board",
    authorId: "session:s1",
    authorName: "Director",
    role: "parent",
    text: "回答",
    tone: "info",
  };
  /* 一条普通工具行（无 thought）+ 一条带用量的思考行：与真实流水同构。 */
  const toolRow = toolItem("session:s1", 1, 6);
  const thinkRow: CollabStreamItem = {
    ...toolItem("session:s1", 1, 7, true),
    thought: { thinking: "…", turn: 1, tokens: 900, cost: 0.02 },
  };
  const meter = meterForItems([boardRow, toolRow, thinkRow]);
  assert.equal(meter.tools, 1, "思考行不该被算成一次工具调用");
  assert.equal(meter.tokens, 900);
  assert.equal(meter.reported, true);
});

test("空段与纯文本段不产生账，界面据此不占位", () => {
  const meter = meterForItems([
    { id: "b", at: 1, kind: "board", authorId: "a", authorName: "A", role: "subagent", text: "x", tone: "info" },
  ]);
  assert.equal(meter.tools, 0);
  assert.equal(meter.reported, false);
});

test("消息头取自己那一轮：同一段里的第 1、2 轮各自独立，不印累计", () => {
  /** 该段共 3 次工具、1200 tokens；按轮该是 2/900 与 1/300。 */
  const stream: CollabStreamItem[] = [
    toolItem("a", 1, 10),
    toolItem("a", 1, 11),
    { ...toolItem("a", 1, 12, true), thought: { thinking: "…", turn: 1, tokens: 900, cost: 0.06 } },
    toolItem("a", 2, 20),
    { ...toolItem("a", 2, 21, true), thought: { thinking: "…", turn: 2, tokens: 300, cost: 0.02 } },
  ];
  const segment = meterForItems(stream);
  assert.equal(segment.tokens, 1200, "段值仍然是整段累计（它现在只做兜底）");
  assert.equal(segment.tools, 3);

  const byTurn = meterByTurn(stream);
  assert.equal(byTurn["a#1"]!.tokens, 900);
  assert.equal(byTurn["a#1"]!.tools, 2);
  assert.equal(byTurn["a#2"]!.tokens, 300);
  assert.equal(byTurn["a#2"]!.tools, 1);
  assert.ok(Math.abs(byTurn["a#1"]!.costUsd - 0.06) < 1e-9);
});

test("按人民币计价的思考费用进 CNY 桶，不污染 USD 桶", () => {
  const items = [
    thought("a", 1, 10, { tokens: 100, cost: 0.02, costCurrency: "CNY" }),
    thought("a", 2, 20, { tokens: 100, cost: 0.03 }),
  ];
  const summary = aggregateUsage(items);
  assert.ok(Math.abs(summary.total.costCny - 0.02) < 1e-9);
  assert.ok(Math.abs(summary.total.costUsd - 0.03) < 1e-9);
  assert.ok(Math.abs(summary.turns.find((t) => t.turn === 1)!.costCny - 0.02) < 1e-9);
  const byTurn = meterByTurn(items);
  assert.ok(Math.abs(byTurn["a#1"].costCny - 0.02) < 1e-9);
  assert.equal(byTurn["a#1"].costUsd, 0);
  assert.ok(Math.abs(meterForItems(items).costCny - 0.02) < 1e-9);
  const meter = meterFromRounds(
    [{ at: 100, tokens: 10, costUsd: 0, costCny: 0.05, toolCalls: 1 }],
    0,
    200,
  )!;
  assert.ok(Math.abs(meter.costCny - 0.05) < 1e-9);
  assert.equal(meter.reported, true);
});
