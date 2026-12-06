import test from "node:test";
import assert from "node:assert/strict";
import type { BoardEntry } from "../contract/domains/board.ts";
import { dispatchSeatAgents, planSeatDispatch, resetBoardDispatchForTest } from "./board-dispatch.ts";

function entry(over: Partial<BoardEntry> = {}): BoardEntry {
  return {
    seq: 1,
    at: 1_000,
    kind: "task",
    text: "拆一下",
    author: { id: "user:local", name: "You", role: "user" },
    ...over,
  };
}

test("结构化 assign 优先：只认团队席位，任务书由 Host 拼", () => {
  resetBoardDispatchForTest();
  const targets = planSeatDispatch(
    entry({
      assign: [
        { seat: "Coder", task: "实现 backpressure" },
        { seat: "路人甲", task: "不该出现" },
        { seat: "coder", task: "重复席位" },
      ],
    }),
  );
  assert.deepEqual(targets.map((target) => target.seat), ["coder"]);
  assert.match(targets[0]!.task, /backpressure/);
});

test("没有结构化 assign 时退到 @seat 开头，非 task 记录一律不动", () => {
  resetBoardDispatchForTest();
  assert.deepEqual(planSeatDispatch(entry({ kind: "note", text: "@coder 改一下" })), []);
  const mentioned = planSeatDispatch(entry({ text: "@coder 改一下 drain()" }));
  assert.equal(mentioned.length, 1);
  assert.equal(mentioned[0]!.seat, "coder");
  assert.match(mentioned[0]!.task, /drain/);
  // 认不出的席位不瞎派
  assert.deepEqual(planSeatDispatch(entry({ text: "@someone 随便改改" })), []);
});

test("幂等：同一个 seq 只派一次，换了 seq 才再派；失败允许重试", async () => {
  resetBoardDispatchForTest();
  const calls: Array<{ name: string; parentSessionId: string }> = [];
  let fail = true;
  const spawn = async (input: { name: string; parentSessionId: string }) => {
    if (fail) throw new Error("boom");
    calls.push({ name: input.name, parentSessionId: input.parentSessionId });
    return {};
  };
  const row = entry({ seq: 7, assign: [{ seat: "QA", task: "跑回归" }] });

  // 第一次失败 → 允许重试
  assert.deepEqual(await dispatchSeatAgents({ sessionId: "s1", entry: row, cwd: "/repo", spawn }), []);
  fail = false;
  assert.deepEqual(await dispatchSeatAgents({ sessionId: "s1", entry: row, cwd: "/repo", spawn }), ["QA"]);
  // 同 seq 再来一次：不重复派
  assert.deepEqual(await dispatchSeatAgents({ sessionId: "s1", entry: row, cwd: "/repo", spawn }), []);
  // 新 seq 是新的派活
  assert.deepEqual(
    await dispatchSeatAgents({ sessionId: "s1", entry: { ...row, seq: 8 }, cwd: "/repo", spawn }),
    ["QA"],
  );
  assert.equal(calls.length, 2);
  assert.equal(calls[0]!.parentSessionId, "s1");
});
