/**
 * 派活包装：没有父会话就明确失败；有就带上 parentSessionId；异常折成报告。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createSubagentSpawn } from "./subagent-spawn.ts";

test("没有父会话：明确失败，不拿假 id 去派活", async () => {
  let called = 0;
  const spawn = createSubagentSpawn({
    sessionId: () => undefined,
    spawnSubagent: async () => { called += 1; return { ok: true, text: "" }; },
  });
  const result = await spawn({ name: "worker-1", task: "干活", cwd: "/work" });
  assert.equal(result.ok, false);
  assert.match(String(result.error), /父会话/);
  assert.equal(called, 0, "不许真的派出去");
});

test("正常：透传 parentSessionId 与 cwd，只回 {ok,text,error}", async () => {
  const seen: unknown[] = [];
  const spawn = createSubagentSpawn({
    sessionId: () => "sess-1",
    spawnSubagent: async (input) => { seen.push(input); return { ok: true, text: "改完了" }; },
  });
  const result = await spawn({ name: "worker-9", task: "修 bug", cwd: "/work/tk" });
  assert.deepEqual(result, { ok: true, text: "改完了" });
  assert.deepEqual(seen[0], { name: "worker-9", task: "修 bug", cwd: "/work/tk", parentSessionId: "sess-1" });
});

test("派活抛异常 / 目录准备失败：都折成 {ok:false}，让 executor 记 failed", async () => {
  const boom = createSubagentSpawn({
    sessionId: () => "s",
    spawnSubagent: async () => { throw new Error("子 Agent 起不来"); },
  });
  assert.equal((await boom({ name: "w", task: "t", cwd: "/c" })).ok, false);
  assert.match(String((await boom({ name: "w", task: "t", cwd: "/c" })).error), /起不来/);

  const badDir = createSubagentSpawn({
    sessionId: () => "s",
    before: () => { throw new Error("worktree add 冲突"); },
    spawnSubagent: async () => ({ ok: true, text: "" }),
  });
  const result = await badDir({ name: "w", task: "t", cwd: "/c" });
  assert.equal(result.ok, false);
  assert.match(String(result.error), /worktree/);
});
