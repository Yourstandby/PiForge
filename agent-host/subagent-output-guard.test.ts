import test from "node:test";
import assert from "node:assert/strict";
import { MAX_TOOL_RESULT_CHARS, truncateToolOutput } from "./subagent-output-guard.ts";
import { resolveSpawnMaxTurns } from "./subagent-budget.ts";

test("短输出原样返回，不做任何包装", () => {
  const out = truncateToolOutput("hello", 100);
  assert.equal(out.truncated, false);
  assert.equal(out.text, "hello");
});

test("超长输出掐头留尾，并带上怎么取细节的提示", () => {
  const text = "A".repeat(4_000) + "B".repeat(6_000);
  const out = truncateToolOutput(text, 1_000);
  assert.equal(out.truncated, true);
  assert.equal(out.originalChars, 10_000);
  assert.ok(out.text.length < text.length);
  assert.ok(out.text.startsWith("A"), "头部保留（定位信息在开头）");
  assert.ok(out.text.endsWith("B"), "尾部保留（报错/结论常在末尾）");
  assert.match(out.text, /输出截断：原文 10000 字符/);
  assert.match(out.text, /offset\/limit/);
});

test("默认阈值：单条工具结果不超过 6k 字符（≈1.5k tokens）", () => {
  assert.equal(MAX_TOOL_RESULT_CHARS, 6_000);
  const out = truncateToolOutput("x".repeat(MAX_TOOL_RESULT_CHARS + 1));
  assert.equal(out.truncated, true);
  assert.ok(out.text.length <= MAX_TOOL_RESULT_CHARS + 200, "截断后仍在该量级：" + out.text.length);
});

test("轮数优先级：显式 > 档位（有计划）> 环境变量 > 档位默认", () => {
  assert.equal(resolveSpawnMaxTurns({ explicit: 3, plan: { steps: 8 }, tierDefault: 20, envTurns: 6 }), 3);
  assert.equal(resolveSpawnMaxTurns({ explicit: null, plan: { steps: 8 }, tierDefault: 20, envTurns: 6 }), null);
  assert.equal(
    resolveSpawnMaxTurns({ plan: { steps: 8 }, tierDefault: 20, envTurns: 6 }),
    20,
    "计划说 8 步就给档位的 20 轮，不被本机 env 腰斩",
  );
  assert.equal(
    resolveSpawnMaxTurns({ plan: null, tierDefault: 12, envTurns: 6 }),
    6,
    "没有计划时才让 env 生效",
  );
  assert.equal(resolveSpawnMaxTurns({ tierDefault: 12, envTurns: null }), 12);
});
