import test from "node:test";
import assert from "node:assert/strict";
import { evaluateTrustCached, forgetTrustVerdict } from "./trust-verdict-cache.ts";

test("同一 cwd 只问一次：Host 冷启动的钱只付一次", async () => {
  forgetTrustVerdict();
  let calls = 0;
  const call = async () => {
    calls += 1;
    return { action: "proceed", trusted: true };
  };
  await evaluateTrustCached(call, "/repo/a");
  await evaluateTrustCached(call, "/repo/a");
  await evaluateTrustCached(call, "/repo/a");
  assert.equal(calls, 1);
});

test("并发请求共享同一次 RPC", async () => {
  forgetTrustVerdict();
  let calls = 0;
  const call = async () => {
    calls += 1;
    await new Promise((resolve) => setTimeout(resolve, 10));
    return { action: "proceed", trusted: false };
  };
  const results = await Promise.all([
    evaluateTrustCached(call, "/repo/b"),
    evaluateTrustCached(call, "/repo/b"),
    evaluateTrustCached(call, "/repo/b"),
  ]);
  assert.equal(calls, 1);
  for (const result of results) assert.equal(result.trusted, false);
});

test("不同 cwd 各自判定，互不串用", async () => {
  forgetTrustVerdict();
  const seen: string[] = [];
  const call = async (cwd: string) => {
    seen.push(cwd);
    return { action: cwd === "/repo/x" ? "proceed" : "prompt" };
  };
  assert.equal((await evaluateTrustCached(call, "/repo/x")).action, "proceed");
  assert.equal((await evaluateTrustCached(call, "/repo/y")).action, "prompt");
  assert.deepEqual(seen, ["/repo/x", "/repo/y"]);
});

test("忘掉判定后重新问一次（用户刚点了信任）", async () => {
  forgetTrustVerdict();
  let calls = 0;
  const call = async () => {
    calls += 1;
    return { action: calls === 1 ? "prompt" : "proceed" };
  };
  assert.equal((await evaluateTrustCached(call, "/repo/c")).action, "prompt");
  forgetTrustVerdict("/repo/c");
  assert.equal((await evaluateTrustCached(call, "/repo/c")).action, "proceed");
  assert.equal(calls, 2);
});

test("失败不写缓存：下一轮重试而不是永远拿坏结果", async () => {
  forgetTrustVerdict();
  let calls = 0;
  const call = async () => {
    calls += 1;
    if (calls === 1) throw new Error("host down");
    return { action: "proceed" };
  };
  await assert.rejects(() => evaluateTrustCached(call, "/repo/d"));
  assert.equal((await evaluateTrustCached(call, "/repo/d")).action, "proceed");
  assert.equal(calls, 2);
});
