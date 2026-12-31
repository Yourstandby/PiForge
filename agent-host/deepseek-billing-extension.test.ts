import test from "node:test";
import assert from "node:assert/strict";
import { applyDeepseekTimeDiscount, deepseekOffPeakFactor } from "../lib/deepseek-cny-pricing.ts";
import { createDeepseekBillingFactory } from "./deepseek-billing-extension.ts";

const at = (iso: string) => new Date(iso).getTime();

test("deepseekOffPeakFactor 高峰原价、其余五折", () => {
  assert.equal(deepseekOffPeakFactor(at("2026-01-05T01:00:00Z")), 1); // 周一 09:00 北京
  assert.equal(deepseekOffPeakFactor(at("2026-01-05T03:59:00Z")), 1); // 11:59
  assert.equal(deepseekOffPeakFactor(at("2026-01-05T04:00:00Z")), 0.5); // 12:00 午休
  assert.equal(deepseekOffPeakFactor(at("2026-01-05T06:00:00Z")), 1); // 14:00
  assert.equal(deepseekOffPeakFactor(at("2026-01-05T10:00:00Z")), 0.5); // 18:00
  assert.equal(deepseekOffPeakFactor(at("2026-01-03T02:00:00Z")), 0.5); // 周六
});

test("applyDeepseekTimeDiscount 只折 DeepSeek、幂等、高峰不改", () => {
  const base = {
    role: "assistant",
    provider: "deepseek",
    model: "deepseek-flash",
    timestamp: at("2026-01-05T20:00:00Z"), // 北京周二 04:00 空闲
    usage: {
      cost: { input: 0.1, output: 0.2, cacheRead: 0.001, cacheWrite: 0, total: 0.301 },
    },
  };
  const adjusted = applyDeepseekTimeDiscount(base);
  assert.ok(adjusted);
  assert.equal(adjusted.usage.cost.total, 0.301 * 0.5);
  assert.equal(adjusted.usage.cost.input, 0.05);
  assert.equal((adjusted.usage.cost as unknown as Record<string, number>).offPeakFactor, 0.5);
  assert.equal(applyDeepseekTimeDiscount(adjusted), null, "已调整过不再打折");
  assert.equal(applyDeepseekTimeDiscount({ ...base, provider: "openai" }), null);
  assert.equal(applyDeepseekTimeDiscount({ ...base, timestamp: at("2026-01-05T02:00:00Z") }), null);
});

test("message_end 扩展在空闲时段返回折后替换消息", () => {
  let handler: ((event: { type: string; message: unknown }) => unknown) | undefined;
  const pi = { on: (name: string, fn: (event: { type: string; message: unknown }) => unknown) => { if (name === "message_end") handler = fn; } };
  createDeepseekBillingFactory()(pi as never);
  assert.ok(handler);
  const message = {
    role: "assistant",
    provider: "deepseek",
    model: "deepseek-flash",
    timestamp: at("2026-01-05T20:00:00Z"),
    usage: { cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0, total: 0.3 } },
  };
  const result = handler({ type: "message_end", message }) as { message?: { usage: { cost: { total: number } } } };
  assert.ok(result?.message);
  assert.equal(result.message.usage.cost.total, 0.15);
  assert.equal(handler({ type: "message_end", message: { role: "user", content: "hi" } }), undefined);
});
