import test from "node:test";
import assert from "node:assert/strict";
import { estimateTokens } from "./live-usage.ts";

test("empty text is zero", () => {
  assert.equal(estimateTokens(""), 0);
});

test("ascii counts four characters per token", () => {
  assert.equal(estimateTokens("abcd"), 1);
  assert.equal(estimateTokens("abcdefgh"), 2);
});

test("cjk counts one token per character", () => {
  assert.equal(estimateTokens("中文测试"), 4);
});

test("fullwidth forms count as cjk", () => {
  assert.equal(estimateTokens("\uff21\uff22"), 2);
  assert.equal(estimateTokens("\uff00\uffef"), 2);
});

test("cjk range boundaries", () => {
  assert.equal(estimateTokens("\u3000"), 1);
  assert.equal(estimateTokens("\u9fff"), 1);
  assert.equal(estimateTokens("\u2fff"), 0); // 非 CJK 区，按 4 字符 1 token 取整
});

test("surrogate pairs count as a single character", () => {
  assert.equal(estimateTokens("\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00"), 1);
  assert.equal(estimateTokens("\u{1d11e}"), 0);
});

test("mixed text adds up", () => {
  assert.equal(estimateTokens("中文abcdefgh"), 4);
});
