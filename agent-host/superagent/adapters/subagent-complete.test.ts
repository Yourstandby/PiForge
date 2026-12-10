/**
 * 文本补全接缝：超时必抛、空文本必抛、正常返回原文。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createTextComplete } from "./subagent-complete.ts";

test("正常返回模型文本", async () => {
  const complete = createTextComplete({ run: async ({ prompt }) => `echo:${prompt}` });
  assert.equal(await complete("hi"), "echo:hi");
});

test("空文本当失败：研判不能把「没说话」当成「不用做」", async () => {
  const complete = createTextComplete({ run: async () => "   " });
  await assert.rejects(() => complete("hi"), /空文本/);
});

test("超时会中止并抛错，信号真的发出去", async () => {
  let aborted = false;
  const complete = createTextComplete({
    timeoutMs: 20,
    run: ({ signal }) => new Promise((_, reject) => {
      signal?.addEventListener("abort", () => { aborted = true; reject(new Error("aborted")); });
    }),
  });
  await assert.rejects(() => complete("hi"), /超时|aborted/);
  assert.equal(aborted, true);
});

test("宿主抛错原样冒出来（由上层记 unavailable）", async () => {
  const complete = createTextComplete({ run: async () => { throw new Error("没有凭据"); } });
  await assert.rejects(() => complete("hi"), /没有凭据/);
});
