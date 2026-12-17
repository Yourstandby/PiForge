/**
 * 口径护栏：单 Agent 的 UsageStrip 与协作底栏必须算同一本账。
 *
 * 踩过的坑：两处各算一套，同一个会话在单 Agent 界面显示 ¥1.7006、在协作界面显示
 * ¥0.0457 —— 谁都没算错，但用户只信其中一个，另一个就成了「计费 bug」。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { compactTokens, quotaTextOf, stripMeters } from "./session-meters.ts";

const stats = {
  tokens: { input: 100, output: 50, cacheRead: 850, cacheWrite: 0 },
  costUsd: 0.0123,
  costCny: 0,
};

test("token 总数是四项相加：缓存读写同样花钱", () => {
  assert.equal(stripMeters({ stats }).tokens, 1000);
});

test("只有 total 字段时用它兜底，不显示 0", () => {
  const onlyTotal = { tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 1234 } };
  assert.equal(stripMeters({ stats: onlyTotal }).tokens, 1234);
});

test("取不到 state 时用推送帧的 usage 兜底：少几格好过整条消失", () => {
  const meters = stripMeters({
    usage: { sessionId: "s", turns: 3, tokens: 2048, costUsd: 0.5, toolCalls: 7, sealed: false, sealedAt: 0, rounds: [] },
  });
  assert.equal(meters.tokens, 2048);
  assert.equal(meters.costUsd, 0.5);
  assert.equal(meters.tools, 7, "工具次数来自日志口径：没上报 usage 的会话也得显示");
  assert.equal(meters.any, true);
});

test("累计真账优先：有 usage 就用整份日志的数，不退回当前分支", () => {
  const meters = stripMeters({
    stats: { tokens: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0 }, costUsd: 0.4398 },
    usage: {
      sessionId: "s",
      turns: 40,
      tokens: 27_000_000,
      costUsd: 2.9404,
      toolCalls: 169,
      sealed: false,
      sealedAt: 0,
      rounds: [],
    },
  });
  /* 被 fork/compaction 丢掉的支线也是真花掉的钱：只算当前分支会明显偏小。 */
  assert.equal(meters.tokens, 27_000_000);
  assert.equal(meters.costUsd, 2.9404);
  /* 缓存命中与上下文仍来自 sessionStats：它们描述「现在」，不是账。 */
  assert.equal(meters.cacheHit, null, "这条 stats 没有分项也没有 cacheHitRate");
});

test("USD 与 CNY 两个桶同源：用整份日志时不拿当前分支的 CNY 来补", () => {
  const meters = stripMeters({
    stats: { tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 }, costUsd: 0.1, costCny: 9.9 },
    usage: {
      sessionId: "s",
      turns: 1,
      tokens: 15,
      costUsd: 0.2,
      costCny: 0,
      toolCalls: 1,
      sealed: false,
      sealedAt: 0,
      rounds: [],
    },
  });
  assert.equal(meters.costUsd, 0.2);
  assert.equal(meters.costCny, 0, "分支的 CNY 桶不能混进整场日志的账");
});

test("上下文占比只有真实窗口才算，缺分母就给 null 而不是 0%", () => {
  assert.equal(stripMeters({ stats }).ctxPercent, null);
  const withBudget = stripMeters({
    stats,
    budget: { tokens: 158000, ceiling: 1000000, ratioToCeiling: 0.158, level: "ok", overshoot: false, hint: "" },
  });
  assert.equal(withBudget.ctxWindowTokens, 1000000);
  assert.ok(Math.abs((withBudget.ctxPercent ?? 0) - 15.8) < 0.001);
  assert.equal(withBudget.ctxLevel, "ok");
});

test("缓存命中：上报优先，没上报就按分项算", () => {
  /* 850 / (100 + 850 + 0) = 89.47% —— 分母含「未命中」与新写入，这才是真实命中率。 */
  assert.ok(Math.abs((stripMeters({ stats }).cacheHit ?? 0) - (850 / 950) * 100) < 0.001);
  assert.equal(stripMeters({ stats: { ...stats, cacheHitRate: 91.2 } }).cacheHit, 91.2);
});

test("一个可信数字都没有时整行不渲染", () => {
  const empty = stripMeters({});
  assert.equal(empty.any, false);
  assert.equal(empty.tokens, 0);
  assert.equal(empty.tools, 0);
});

test("Token 缩写与额度文案两处共用同一实现", () => {
  assert.equal(compactTokens(1_048_576), "1M");
  assert.equal(compactTokens(159_900), "160k");
  assert.equal(compactTokens(7), "7");
  assert.equal(
    quotaTextOf({ providerName: "DeepSeek", balance: [{ total: "84.91", currency: "CNY" }] } as never),
    "DeepSeek 84.91 CNY",
  );
  assert.equal(quotaTextOf(null), null);
});
