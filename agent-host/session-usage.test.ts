import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  atOfRecord,
  computeUsage,
  readSessionUsage,
  resetSessionUsageForTest,
  tokensOf,
  toolCallsOfRecord,
  usageOfRecord,
  SEAL_MS,
} from "./session-usage.ts";

/** 日志里真实的一条 assistant 记录（字段照抄 jsonl，别照文档手编）。 */
function line(usage: Record<string, unknown> | null, role = "assistant"): string {
  return JSON.stringify({
    type: "message",
    message: { role, content: [], ...(usage ? { usage } : {}) },
  });
}

test("四项 token 全算，缺 totalTokens 时自己加，只取 cost.total", () => {
  // 拆账：realTokens = 全价项（input + cacheWrite + output），cacheTokens = 命中缓存那部分。
  // 熔断只看 realTokens，面板两个数都展示；相加仍等于 tokens。
  assert.deepEqual(
    tokensOf({ input: 100, output: 20, cacheRead: 30, cacheWrite: 5, cost: { total: 0.01 } }),
    {
      tokens: 155,
      costUsd: 0.01,
      costCny: 0,
      cacheTokens: 30,
      realTokens: 125,
      input: 100,
      output: 20,
      cacheRead: 30,
      cacheWrite: 5,
      reasoning: 0,
    },
  );
  assert.deepEqual(tokensOf({ input: 1, output: 1, totalTokens: 7843, cost: 0.002 }), {
    tokens: 7843,
    costUsd: 0.002,
    costCny: 0,
    cacheTokens: 0,
    realTokens: 2,
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
  });
  // CNY 报价的模型：金额进 CNY 桶，不再被当成美元再乘一次汇率。
  assert.deepEqual(
    tokensOf({ input: 10, output: 5, cost: { total: 0.42, currency: "CNY" } }),
    {
      tokens: 15,
      costUsd: 0,
      costCny: 0.42,
      cacheTokens: 0,
      realTokens: 15,
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      reasoning: 0,
    },
  );
  assert.equal(tokensOf(null), null);
  assert.equal(tokensOf({}), null);
});

test("未标 currency 时统一按 USD 桶入账（pi 目录是美元报价），显式 CNY 才进 CNY 桶", () => {
  const usage = { input: 100, output: 50, cost: { total: 0.09 } };
  const bare = tokensOf(usage);
  assert.equal(bare?.costUsd, 0.09);
  const ds = tokensOf(usage, "deepseek");
  assert.equal(ds?.costUsd, 0.09);
  assert.equal(ds?.costCny, 0);
  const record = JSON.stringify({
    type: "message",
    message: { role: "assistant", provider: "deepseek", model: "deepseek-flash", content: [], usage },
  });
  assert.equal(usageOfRecord(JSON.parse(record))?.costUsd, 0.09);
  const cny = tokensOf({ ...usage, cost: { total: 0.09, currency: "CNY" } }, "deepseek");
  assert.equal(cny?.costCny, 0.09);
  assert.equal(cny?.costUsd, 0);
});

test("只认 role=assistant 的记录：用户消息带 usage 也不算", () => {
  assert.equal(usageOfRecord({ type: "message", message: { role: "user", usage: { input: 10 } } }), null);
  assert.ok(usageOfRecord({ type: "message", message: { role: "assistant", usage: { input: 10 } } }));
});

test("整场合计：每轮累加，重试的轮次也算钱", () => {
  const usage = computeUsage("s1", [
    JSON.stringify({ type: "session" }),
    line({ input: 100, output: 10, cacheRead: 0, cacheWrite: 0, cost: { total: 0.01 } }),
    line({ input: 200, output: 20, cacheRead: 50, cacheWrite: 0, cost: { total: 0.02 } }),
    line({ input: 300, output: 30, cacheRead: 0, cacheWrite: 0, cost: { total: 0.03 } }),
    "not json",
    "",
  ]);
  assert.equal(usage.turns, 3);
  assert.equal(usage.tokens, 710);
  assert.ok(Math.abs(usage.costUsd - 0.06) < 1e-9);
  assert.equal(usage.costCny, 0);
  /* 分项合计与 tokens 同源，供计费弹窗直接展示整场账。 */
  assert.deepEqual(usage.tokensBreakdown, {
    input: 600,
    output: 60,
    cacheRead: 50,
    cacheWrite: 0,
    reasoning: 0,
  });
  assert.equal(usage.sealed, false, "刚写到一半的日志不该被冻结");
});

test("文件没再变动且静置超过 SEAL_MS：冻结，之后数字不再变", () => {
  const dir = mkdtempSync(join(tmpdir(), "piforge-usage-"));
  try {
    resetSessionUsageForTest();
    const file = join(dir, "s.jsonl");
    writeFileSync(file, [line({ input: 10, cost: { total: 0.001 } })].join("\n"), "utf8");

    const fresh = readSessionUsage("s1", file, Date.now());
    assert.equal(fresh?.tokens, 10);
    assert.equal(fresh?.sealed, false);

    const later = readSessionUsage("s1", file, Date.now() + SEAL_MS + 1_000);
    assert.equal(later?.sealed, true, "静置够久就该冻上");

    /* 文件没变时继续返回冻结值；会话恢复后又追加记录就必须解冻重算。 */
    const same = readSessionUsage("s1", file, Date.now() + SEAL_MS + 5_000);
    assert.equal(same?.tokens, 10);
    assert.equal(same?.sealed, true);

    writeFileSync(file, [line({ input: 10, cost: { total: 0.001 } }), line({ input: 999, cost: { total: 1 } })].join("\n"), "utf8");
    const after = readSessionUsage("s1", file, Date.now());
    assert.equal(after?.tokens, 1009, "追加记录后不能再拿冻结的旧账");
    assert.equal(after?.sealed, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("工具次数：只数 assistant 的 toolCall 块，toolResult 不算", () => {
  const call = (name: string) => ({ type: "toolCall", id: `call_${name}`, name, arguments: {} });
  const assistant = JSON.stringify({
    type: "message",
    message: { role: "assistant", content: [{ type: "text", text: "…" }, call("bash"), call("read")] },
  });
  const toolResult = JSON.stringify({ type: "message", message: { role: "toolResult", content: [call("bash")] } });
  const userMessage = JSON.stringify({ type: "message", message: { role: "user", content: "hi" } });

  /* toolCallsOfRecord 收的是**解析后的记录**（computeUsage 里就是先 JSON.parse 再调），
     传原始行串进去只会得到 0 —— 这条断言原来就是被这个坑绊住的。 */
  assert.equal(toolCallsOfRecord(JSON.parse(assistant)), 2);
  assert.equal(toolCallsOfRecord(JSON.parse(toolResult)), 0, "结果是结果，不是又一次调用");
  assert.equal(toolCallsOfRecord(JSON.parse(userMessage)), 0);
  assert.equal(toolCallsOfRecord({ type: "session" }), 0);
  assert.equal(toolCallsOfRecord(null), 0);
  assert.equal(toolCallsOfRecord({ type: "message", message: { role: "assistant", content: "plain" } }), 0);

  assert.equal(computeUsage("s1", [assistant, toolResult]).toolCalls, 2);
});

test("没有 usage 的轮次里调的工具也一起算进整场", () => {
  const assistantNoUsage = JSON.stringify({
    type: "message",
    message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: {} }] },
  });
  const usage = computeUsage("s2", [assistantNoUsage, line({ input: 10, cost: { total: 0.001 } })]);
  assert.equal(usage.toolCalls, 1, "零用量会话里调过工具，也得留下痕迹");
  assert.equal(usage.turns, 1, "turns 仍只数有 usage 的轮次");
  assert.equal(usage.tokens, 10);
});

test("逐轮用量：每轮带上时间戳，前端才能按时间窗把账归到某一段消息", () => {
  const round = (at: number, input: number, cost: number) =>
    JSON.stringify({
      type: "message",
      timestamp: at,
      message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: {} }], usage: { input, output: 0, cost: { total: cost } } },
    });
  const usage = computeUsage("s1", [round(1_000, 100, 0.01), round(2_000, 300, 0.02)]);
  assert.equal(usage.rounds.length, 2);
  assert.deepEqual(usage.rounds.map((item) => item.at), [1_000, 2_000]);
  assert.equal(usage.rounds[1]!.tokens, 300);
  assert.ok(Math.abs(usage.rounds[1]!.costUsd - 0.02) < 1e-9);
  assert.equal(usage.rounds[0]!.toolCalls, 1, "工具次数要跟着它那一轮走");
  assert.equal(usage.tokens, 400, "整场合计没变");
});

test("时间戳解析不出就记 0：宁缺勿错，别把账算到别人头上", () => {
  assert.equal(atOfRecord({ type: "message", message: { role: "assistant" } }), 0);
  assert.equal(atOfRecord({ timestamp: 1_700_000_000_000 }), 1_700_000_000_000);
  assert.equal(atOfRecord({ timestamp: "2026-12-09T06:51:00.000Z" }), Date.parse("2026-12-09T06:51:00.000Z"));
});

test("文件不存在时返回 null，不抛", () => {
  resetSessionUsageForTest();
  assert.equal(readSessionUsage("nope", join(tmpdir(), "no-such-dir", "x.jsonl")), null);
});
