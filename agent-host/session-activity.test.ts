import test from "node:test";
import assert from "node:assert/strict";
import {
  forgetSessionActivity,
  getSessionActivity,
  recordSessionActivity,
  resetSessionActivityForTest,
} from "./session-activity.ts";

test("主 Agent 的工具与思考进活动快照，agent_end 回到 idle", () => {
  resetSessionActivityForTest();
  recordSessionActivity("s1", {
    type: "tool_execution_start",
    toolCallId: "t1",
    toolName: "bash",
    args: { command: "npm test" },
  });
  let snapshot = getSessionActivity();
  assert.equal(snapshot.length, 1);
  assert.equal(snapshot[0]!.sessionId, "s1");
  assert.equal(snapshot[0]!.status, "working");
  assert.equal(snapshot[0]!.toolCalls[0]!.detail, "npm test");

  recordSessionActivity("s1", {
    type: "tool_execution_end",
    toolCallId: "t1",
    toolName: "bash",
    result: "all green",
    isError: false,
  });
  snapshot = getSessionActivity();
  assert.equal(snapshot[0]!.toolCalls[0]!.status, "ok");
  assert.equal(snapshot[0]!.toolCalls[0]!.result, "all green");
  assert.equal(snapshot[0]!.status, "thinking");

  recordSessionActivity("s1", {
    type: "message_end",
    message: { content: [{ type: "thinking", thinking: "先读代码再改" }] },
  });
  snapshot = getSessionActivity();
  assert.equal(snapshot[0]!.thoughts[0]!.thinking, "先读代码再改");

  recordSessionActivity("s1", { type: "agent_end" });
  assert.equal(getSessionActivity()[0]!.status, "idle");
});

test("有界：工具只留最近 24 条，会话销毁后不留幽灵", () => {
  resetSessionActivityForTest();
  for (let index = 0; index < 30; index += 1) {
    recordSessionActivity("s1", {
      type: "tool_execution_start",
      toolCallId: "t" + index,
      toolName: "read",
      args: { path: "src/file-" + index + ".ts" },
    });
  }
  const snapshot = getSessionActivity();
  assert.equal(snapshot[0]!.toolCalls.length, 24);
  assert.equal(snapshot[0]!.toolCalls[23]!.detail, "src/file-29.ts");

  forgetSessionActivity("s1");
  assert.deepEqual(getSessionActivity(), []);
});
