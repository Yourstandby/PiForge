import assert from "node:assert/strict";
import test from "node:test";
import type { AgentMessage } from "../../lib/types.ts";
import {
  calculateSessionActivity,
  calculateSessionStats,
  modelCurrency,
  stampUsageCurrency,
  usageCostBuckets,
} from "./session-stats.ts";

test("returns null when there are no usage values", () => {
  const messages: AgentMessage[] = [
    { role: "user", content: "hello" },
    {
      role: "assistant",
      content: [{ type: "text", text: "hi" }],
      model: "claude",
      provider: "anthropic",
    },
  ];

  assert.equal(calculateSessionStats(messages), null);
});

test("sums assistant usage and cost and calculates cacheHitRate", () => {
  const messages: AgentMessage[] = [
    { role: "user", content: "hello" },
    {
      role: "assistant",
      content: [{ type: "text", text: "first" }],
      model: "claude",
      provider: "anthropic",
      usage: {
        input: 10,
        output: 20,
        cacheRead: 30,
        cacheWrite: 40,
        cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 10 },
      },
    },
    {
      role: "assistant",
      content: [{ type: "text", text: "second" }],
      model: "claude",
      provider: "anthropic",
      usage: {
        input: 1,
        output: 2,
        cacheRead: 3,
        cacheWrite: 4,
        cost: { input: 0.1, output: 0.2, cacheRead: 0.3, cacheWrite: 0.4, total: 1 },
      },
    },
  ];

  assert.deepEqual(calculateSessionStats(messages), {
    tokens: { input: 11, output: 22, cacheRead: 33, cacheWrite: 44, total: 110 },
    cacheHitRate: 37.5,
    cost: 11,
    costUsd: 11,
    costCny: 0,
  });
});

test("sums reasoning tokens separately without adding them to total", () => {
  const messages: AgentMessage[] = [
    { role: "user", content: "hello" },
    {
      role: "assistant",
      content: [{ type: "text", text: "thinking..." }],
      model: "claude",
      provider: "anthropic",
      usage: {
        input: 10,
        output: 20,
        reasoning: 8,
        cacheRead: 0,
        cacheWrite: 0,
        cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, total: 3 },
      },
    },
  ];

  assert.deepEqual(calculateSessionStats(messages), {
    tokens: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 8, total: 30 },
    cacheHitRate: 0,
    cost: 3,
    costUsd: 3,
    costCny: 0,
  });
});

test("calculateSessionActivity counts turns and tool calls with error flags", () => {
  const messages: AgentMessage[] = [
    { role: "user", content: "first" },
    {
      role: "assistant",
      content: [
        { type: "toolCall", toolCallId: "t1", toolName: "read", input: {} },
        { type: "toolCall", toolCallId: "t2", toolName: "bash", input: {} },
        { type: "text", text: "done" },
      ],
      model: "claude",
      provider: "anthropic",
    },
    {
      role: "toolResult",
      toolCallId: "t1",
      toolName: "read",
      content: [{ type: "text", text: "ok" }],
    },
    {
      role: "toolResult",
      toolCallId: "t2",
      toolName: "bash",
      content: [{ type: "text", text: "boom" }],
      isError: true,
    },
    { role: "user", content: "second" },
    {
      role: "assistant",
      content: [{ type: "toolCall", toolCallId: "t3", toolName: "read", input: {} }],
      model: "claude",
      provider: "anthropic",
    },
  ];

  const activity = calculateSessionActivity(messages);
  assert.equal(activity.turns, 2);
  assert.equal(activity.toolCalls.total, 3);
  assert.deepEqual(activity.toolCalls.byTool, [
    { name: "read", count: 2, errors: 0 },
    { name: "bash", count: 1, errors: 1 },
  ]);
});

test("calculateSessionActivity is zeroed out for an empty transcript", () => {
  assert.deepEqual(calculateSessionActivity([]), {
    turns: 0,
    toolCalls: { total: 0, byTool: [] },
  });
});

import { registerModelCurrencies } from "./session-stats.ts";

test("keeps CNY-priced models in their own bucket instead of converting them again", () => {
  registerModelCurrencies({ "deepseek/deepseek-flash": "CNY" });
  const messages: AgentMessage[] = [
    {
      role: "assistant",
      content: [{ type: "text", text: "ok" }],
      model: "deepseek-flash",
      provider: "deepseek",
      usage: {
        input: 1000,
        output: 1000,
        cacheRead: 0,
        cacheWrite: 0,
        cost: { input: 0.3, output: 1.2, cacheRead: 0, cacheWrite: 0, total: 1.5 },
      },
    },
  ];
  const stats = calculateSessionStats(messages);
  assert.equal(stats?.costUsd, 0);
  assert.equal(stats?.costCny, 1.5);
  assert.equal(stats?.cost, 1.5);
  registerModelCurrencies(null);
});

test("usage.cost.currency wins over the model registry", () => {
  registerModelCurrencies(null);
  const messages: AgentMessage[] = [
    {
      role: "assistant",
      content: [{ type: "text", text: "ok" }],
      model: "deepseek-flash",
      provider: "deepseek",
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 2, currency: "CNY" },
      },
    },
  ];
  assert.equal(calculateSessionStats(messages)?.costCny, 2);
  assert.equal(calculateSessionStats(messages)?.costUsd, 0);
});

test("DeepSeek 未显式声明币种时按 CNY 兜底（目录价是人民币，不能再乘汇率）", () => {
  registerModelCurrencies(null);
  assert.equal(modelCurrency("deepseek", "deepseek-flash"), "CNY");
  assert.equal(modelCurrency("anthropic", "claude-sonnet-4-5"), "USD");
  const raw = {
    role: "assistant" as const,
    provider: "deepseek",
    model: "deepseek-flash",
    usage: {
      input: 100,
      output: 50,
      cacheRead: 0,
      cacheWrite: 0,
      cost: { input: 0.03, output: 0.06, cacheRead: 0, cacheWrite: 0, total: 0.09 },
    },
  };
  const [stamped] = stampUsageCurrency([raw]);
  assert.equal((stamped.usage.cost as { currency?: string }).currency, "CNY");
  assert.equal((raw.usage.cost as { currency?: string }).currency, undefined, "不能改原对象");
  assert.equal(calculateSessionStats([stamped as never])?.costCny, 0.09);
  assert.equal(calculateSessionStats([stamped as never])?.costUsd, 0);
});

test("usageCostBuckets：Transcript 与计费弹窗共用同一分桶（USD 进 usd、CNY 进 cny）", () => {
  registerModelCurrencies({ "deepseek/deepseek-flash": "CNY" });
  const usd = {
    input: 1000,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: { input: 0.3, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.3 },
  };
  const cny = {
    ...usd,
    cost: { ...usd.cost, total: 1.5, currency: "CNY" as const },
  };
  assert.deepEqual(usageCostBuckets(usd), { usd: 0.3, cny: 0 });
  assert.deepEqual(usageCostBuckets(usd, "deepseek", "deepseek-flash"), { usd: 0, cny: 0.3 });
  assert.deepEqual(usageCostBuckets(cny, "deepseek", "deepseek-flash"), { usd: 0, cny: 1.5 });
  assert.deepEqual(usageCostBuckets(undefined), { usd: 0, cny: 0 });
  registerModelCurrencies(null);
});
