import assert from "node:assert/strict";
import test from "node:test";
import { classifyTermLine, termLines, termSummary } from "./term.ts";

test("终端行按前缀分色：通过 / 失败 / 普通", () => {
  assert.equal(classifyTermLine("✓ 22 passed"), "ok");
  assert.equal(classifyTermLine("X 2 failed  sync/batchWrite.test.ts"), "bad");
  assert.equal(classifyTermLine("   × drains under 512 concurrent writers 5121ms"), "bad");
  assert.equal(classifyTermLine("drains under 512 concurrent writers"), "dim");
  assert.equal(classifyTermLine(""), "dim");
});

test("termSummary 用输出里已有的数字做徽标", () => {
  const out = ["✓ 22 passed", "X 2 failed  sync/batchWrite.test.ts", "× drains under 512 concurrent writers 5121ms"].join("\n");
  assert.equal(termSummary(out, "fail"), "2 failed · 5121ms");
  assert.equal(termSummary("✓ 22 passed", "ok"), "22 passed");
  /* 取不到数字就退回语气词，不编造指标。 */
  assert.equal(termSummary("done", "ok"), "通过");
  assert.equal(termSummary("", "fail"), "失败");
  assert.equal(termSummary("", "running"), "运行中");
});

test("termLines 只留前 N 行并截断超长行", () => {
  const output = Array.from({ length: 30 }, (_, index) => "line " + index).join("\n");
  const lines = termLines(output, 4, 10);
  assert.equal(lines.length, 4);
  assert.equal(lines[0]!.text, "line 0");
  const long = termLines("x".repeat(400), 1, 10);
  assert.equal(long[0]!.text.length, 11);
  assert.ok(long[0]!.text.endsWith("…"));
});
