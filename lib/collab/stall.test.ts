import test from "node:test";
import assert from "node:assert/strict";
import { detectStall } from "./stall.ts";

const tool = (startedAt: number, status = "ok") => ({ startedAt, status });
const thought = (at: number, turn = 1) => ({ at, turn });

test("说了要做、一次工具都没调：判空转并给出轮次", () => {
  const signal = detectStall({
    parentWorking: false,
    openTasks: 1,
    toolCalls: [tool(100)],
    thoughts: [thought(200, 3)],
  });
  assert.equal(signal.stalled, true);
  assert.equal(signal.reason, "stalled");
  assert.equal(signal.turn, 3);
});

test("还在跑 / 没有未完成交付：都不算空转", () => {
  const base = { openTasks: 1, toolCalls: [tool(100)], thoughts: [thought(200)] };
  assert.equal(detectStall({ ...base, parentWorking: true }).reason, "working");
  assert.equal(detectStall({ ...base, parentWorking: false, openTasks: 0 }).reason, "no-open-task");
});

test("有工具还挂着 running：那是没回包，不是空转", () => {
  const signal = detectStall({
    parentWorking: false,
    openTasks: 1,
    toolCalls: [tool(300, "running")],
    thoughts: [thought(200)],
  });
  assert.equal(signal.stalled, false);
  assert.equal(signal.reason, "tool-running");
});

test("最后一轮之后动过手：只是还没轮到它说话", () => {
  const signal = detectStall({
    parentWorking: false,
    openTasks: 1,
    toolCalls: [tool(100), tool(300)],
    thoughts: [thought(200)],
  });
  assert.equal(signal.stalled, false);
  assert.equal(signal.reason, "acted-after-thought");
});

test("没有思考记录：证据不足，不判空转", () => {
  const signal = detectStall({ parentWorking: false, openTasks: 2, toolCalls: [], thoughts: [] });
  assert.equal(signal.stalled, false);
  assert.equal(signal.reason, "no-thought");
  assert.equal(signal.turn, null);
});
