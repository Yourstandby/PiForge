import assert from "node:assert/strict";
import test from "node:test";
import { classifyTermLine, termLines } from "./term.ts";

test("终端行按前缀分色：通过 / 失败 / 普通", () => {
  assert.equal(classifyTermLine("✓ 22 passed"), "ok");
  assert.equal(classifyTermLine("X 2 failed  sync/batchWrite.test.ts"), "bad");
  assert.equal(classifyTermLine("   × drains under 512 concurrent writers 5121ms"), "bad");
  assert.equal(classifyTermLine("drains under 512 concurrent writers"), "dim");
  assert.equal(classifyTermLine(""), "dim");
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
