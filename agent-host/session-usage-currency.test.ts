import test from "node:test";
import assert from "node:assert/strict";
import { tokensOf, computeUsage } from "./session-usage.ts";

test("整份日志汇总：模型目录声明 CNY 的自定义模型进 CNY 桶", () => {
  const currencies = { "custom/glm-4": "CNY" as const };
  const amount = tokensOf(
    { input: 1000, output: 500, cost: { total: 0.5 } },
    "custom",
    "glm-4",
    currencies,
  )!;
  assert.equal(amount.costUsd, 0);
  assert.ok(Math.abs(amount.costCny - 0.5) < 1e-9);

  const line = JSON.stringify({
    type: "message",
    message: {
      role: "assistant",
      provider: "custom",
      model: "glm-4",
      usage: { input: 1000, output: 500, cost: { total: 0.5 } },
    },
  });
  const usage = computeUsage("s1", [line], currencies);
  assert.equal(usage.costUsd, 0);
  assert.ok(Math.abs(usage.costCny - 0.5) < 1e-9);
  assert.ok(Math.abs(usage.rounds[0].costCny - 0.5) < 1e-9);
});
