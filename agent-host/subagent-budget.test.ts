import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_MODEL_WINDOW,
  FLOOR_TOKENS,
  MIN_USABLE_TOKENS,
  WINDOW_CEILING_RATIO,
  COLLAB_BUDGET_ENV,
  POOL_WARN_RATIO,
  createBudgetLedger,
  poolCapFor,
  poolUsedRatio,
  estimateTaskTokens,
  resolveSubagentBudget,
  resolveTier,
} from "./subagent-budget.ts";

test("档位：按文件数/步骤数/形态判定", () => {
  assert.equal(resolveTier(null), "normal", "没给计划不猜小任务，按常规档兜底");
  assert.equal(resolveTier({ kind: "impl" }), "normal", "只给形态没给数字不许掉 probe（6 轮比不传还惨）");
  assert.equal(resolveTier({ files: 1 }), "probe");
  assert.equal(resolveTier({ files: 3 }), "normal");
  assert.equal(resolveTier({ steps: 2 }), "normal");
  assert.equal(resolveTier({ files: 8 }), "heavy");
  assert.equal(resolveTier({ steps: 5 }), "heavy");
  assert.equal(resolveTier({ kind: "diff", files: 1 }), "heavy");
  assert.equal(resolveTier({ kind: "sweep" }), "sweep");
});

test("normal 档跟随模型窗口 25%（用户定的默认档）", () => {
  const b = resolveSubagentBudget({ plan: { files: 4 }, windowTokens: 200_000 });
  assert.equal(b.tier, "normal");
  // 200k × 0.25 = 50k，低于熔断线（FLOOR_TOKENS = CONTEXT_BREAKER_TOKENS = 64k）时按 64k 兜底：
  // 分给子 Agent 的预算不能比它自己的熔断阈值还低，否则开局即自杀。
  assert.equal(b.tokens, 64_000, "200k × 0.25 被 64k 下限抬起");
  assert.equal(b.maxTurns, 12);
  assert.equal(b.exhausted, false);

  const big = resolveSubagentBudget({ plan: { files: 4 }, windowTokens: 1_000_000 });
  assert.equal(big.tokens, 250_000, "1M 窗口给到 250k，不是固定 50k");
});

test("估算抬高下限：文件多时给得比窗口比例还多，但不超过窗口 80%", () => {
  const est = estimateTaskTokens({ steps: 6, files: 10 });
  assert.equal(est, 6 * 4_000 + 10 * 8_000);
  const b = resolveSubagentBudget({ plan: { steps: 6, files: 10 }, windowTokens: 32_000 });
  assert.ok(b.tokens <= 32_000 * WINDOW_CEILING_RATIO, "小窗口按 80% 封顶：" + b.tokens);
  assert.equal(b.tier, "heavy");
});

test("优先级：显式 > 环境变量 > 自动估", () => {
  const explicit = resolveSubagentBudget({
    explicitTokens: 90_000, plan: { files: 1 }, windowTokens: 200_000,
    env: { PIFORGE_SUBAGENT_CONTEXT_TOKENS: "30000" },
  });
  assert.equal(explicit.tokens, 90_000);

  const fromEnv = resolveSubagentBudget({
    plan: { files: 1 }, windowTokens: 200_000, env: { PIFORGE_SUBAGENT_CONTEXT_TOKENS: "30000" },
  });
  // 环境变量优先于自动估，但仍要过同一道下限：30k < 64k，抬到 64k。
  assert.equal(fromEnv.tokens, 64_000);

  const auto = resolveSubagentBudget({ plan: { files: 1 }, windowTokens: 200_000, env: {} });
  assert.equal(auto.reason.includes("probe"), true);
});

test("预算账本：预留防超卖，结算只吃自己的预留，收尾把余额退回池子", () => {
  const ledger = createBudgetLedger(100_000);
  assert.deepEqual(ledger.snapshot(), { cap: 100_000, spent: 0, reserved: 0, remaining: 100_000 });

  // 第一个子 Agent 预留 60k：第二个人看到的余额必须已经扣掉这 60k，否则两人超卖同一笔。
  ledger.reserve(60_000);
  assert.equal(ledger.snapshot().remaining, 40_000);
  ledger.reserve(80_000);
  assert.equal(ledger.snapshot().reserved, 100_000, "预留要按余额夹紧，不能超过池子上限");

  // 实耗先吃预留，超出部分才计成已花。
  ledger.settle(45_000);
  assert.equal(ledger.snapshot().reserved, 55_000);
  assert.equal(ledger.snapshot().spent, 45_000);
  assert.equal(ledger.snapshot().remaining, 0);

  // 收尾退回没用掉的预留 = 省下的额度自动让给下一个。
  ledger.release(55_000);
  assert.deepEqual(ledger.snapshot(), { cap: 100_000, spent: 45_000, reserved: 0, remaining: 55_000 });
});

test("缺口账：已花 + 预留一起扣，用尽时的原因要把两个数都说出来", () => {
  const dry = resolveSubagentBudget({
    plan: { files: 4 }, windowTokens: 200_000, sessionSpentTokens: 300_000, sessionReservedTokens: 100_000,
  });
  assert.equal(dry.exhausted, true);
  assert.match(dry.reason, /预留 100000/);
});

test("窗口未知时按 200k 兜底", () => {
  const b = resolveSubagentBudget({ plan: { files: 4 } });
  assert.equal(b.tokens, Math.max(DEFAULT_MODEL_WINDOW * 0.25, FLOOR_TOKENS));
});

test("会话总预算：剩余不够就按余额降档，低于可用线直接停派", () => {
  // 会话总额 = 200k × 2 = 400k，已花 380k，剩 20k：既要降档也不能低于可用线。
  const tight = resolveSubagentBudget({
    plan: { files: 4 }, windowTokens: 200_000, sessionSpentTokens: 380_000,
  });
  assert.equal(tight.exhausted, false);
  assert.ok(tight.tokens <= 20_000, "不能超过余额：" + tight.tokens);
  assert.ok(tight.tokens >= Math.min(FLOOR_TOKENS, 20_000));
  assert.equal(tight.reason.includes("会话余额"), true);

  const dry = resolveSubagentBudget({
    plan: { files: 4 }, windowTokens: 200_000, sessionSpentTokens: 400_000 - MIN_USABLE_TOKENS + 1,
  });
  assert.equal(dry.exhausted, true);
  assert.equal(dry.tokens, 0);
  assert.equal(dry.reason.includes("用尽"), true);
});

test("显式预算也受窗口 80% 与余额双重夹紧", () => {
  const b = resolveSubagentBudget({ explicitTokens: 10_000_000, windowTokens: 200_000 });
  assert.equal(b.tokens, Math.round(200_000 * WINDOW_CEILING_RATIO));
});

test("协作场预算：环境变量显式覆盖，非法值回落窗口 × 2", () => {
  assert.equal(poolCapFor(200_000, {}), 400_000);
  assert.equal(poolCapFor(200_000, { [COLLAB_BUDGET_ENV]: "150000" }), 150_000);
  assert.equal(poolCapFor(200_000, { [COLLAB_BUDGET_ENV]: "abc" }), 400_000);
  assert.equal(poolCapFor(200_000, { [COLLAB_BUDGET_ENV]: "100" }), 400_000, "低于可用线当没配");
});

test("协作场占用比例：已花 + 已预留同口径，到 80% 才提醒", () => {
  assert.equal(poolUsedRatio({ cap: 400_000, spent: 100_000 }), 0.25);
  assert.equal(poolUsedRatio({ cap: 400_000, spent: 300_000, reserved: 20_000 }), 0.8);
  assert.equal(poolUsedRatio({ cap: 0, spent: 10 }), 0);
  assert.equal(poolUsedRatio({ cap: 400_000, spent: 300_000, reserved: 20_000 }) >= POOL_WARN_RATIO, true);
});
