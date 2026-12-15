import test from "node:test";
import assert from "node:assert/strict";
import { createAgentEventMapper } from "./agent-event-mapper.ts";

const assistant = (text: string, thinking = "") => ({
  id: "msg-1",
  role: "assistant",
  content: [
    ...(thinking ? [{ type: "thinking", thinking }] : []),
    ...(text ? [{ type: "text", text }] : []),
  ],
});

test("一轮的生命周期：agent_start → run.started，agent_end → run.finished", () => {
  const mapper = createAgentEventMapper("s1");
  assert.deepEqual(mapper.map({ type: "agent_start" }), [
    { type: "run.started", runId: "s1#1", sessionId: "s1" },
  ]);
  assert.deepEqual(mapper.map({ type: "agent_end" }), [
    { type: "run.finished", runId: "s1#1", reason: "completed" },
  ]);
  assert.deepEqual(mapper.map({ type: "agent_start" }), [
    { type: "run.started", runId: "s1#2", sessionId: "s1" },
  ]);
});

test("message_update 给累计内容，映射出差量（文本与思考分开）", () => {
  const mapper = createAgentEventMapper("s1");
  mapper.map({ type: "agent_start" });
  assert.deepEqual(mapper.map({ type: "message_start", message: assistant("") }), []);
  assert.deepEqual(mapper.map({ type: "message_update", message: assistant("hel", "pon") }), [
    { type: "text.delta", messageId: "msg-1", delta: "hel" },
    { type: "thinking.delta", messageId: "msg-1", delta: "pon" },
  ]);
  assert.deepEqual(mapper.map({ type: "message_update", message: assistant("hello", "ponder") }), [
    { type: "text.delta", messageId: "msg-1", delta: "lo" },
    { type: "thinking.delta", messageId: "msg-1", delta: "der" },
  ]);
  // 内容没变就不发事件
  assert.deepEqual(mapper.map({ type: "message_update", message: assistant("hello", "ponder") }), []);
});

test("工具：tool_execution_start/end → tool.start / tool.result", () => {
  const mapper = createAgentEventMapper("s1");
  assert.deepEqual(
    mapper.map({ type: "tool_execution_start", toolCallId: "c1", toolName: "read", args: { path: "a.ts" } }),
    [{ type: "tool.start", toolCallId: "c1", toolName: "read", args: { path: "a.ts" } }],
  );
  assert.deepEqual(
    mapper.map({ type: "tool_execution_end", toolCallId: "c1", result: { content: [{ type: "text", text: "ok" }] } }),
    [{ type: "tool.result", toolCallId: "c1", ok: true, output: "ok" }],
  );
  assert.deepEqual(
    mapper.map({ type: "tool_execution_end", toolCallId: "c2", isError: true, result: "boom" }),
    [{ type: "tool.result", toolCallId: "c2", ok: false, error: "boom" }],
  );
});

test("agent_error → run.error，并结束当前 run", () => {
  const mapper = createAgentEventMapper("s1");
  mapper.map({ type: "agent_start" });
  assert.deepEqual(mapper.map({ type: "agent_error", error: "provider 401", code: "auth" }), [
    { type: "run.error", message: "provider 401", code: "auth" },
  ]);
  // run 已结束，再来的 agent_end 用同一个 runId 兜底
  assert.deepEqual(mapper.map({ type: "agent_end" }), [
    { type: "run.finished", runId: "s1#1", reason: "completed" },
  ]);
});

test("不认识的事件与用户消息一律忽略", () => {
  const mapper = createAgentEventMapper("s1");
  assert.deepEqual(mapper.map({ type: "agent_settled" }), []);
  assert.deepEqual(mapper.map({ type: "message_update", message: { role: "user", content: "hi" } }), []);
  assert.deepEqual(mapper.map(null), []);
});
