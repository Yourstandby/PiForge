import test from "node:test";
import assert from "node:assert/strict";
import { RpiEventMapper } from "./rpi-agent-events.ts";

/**
 * fixture 照抄上游 `crates/rpi-cli/src/rpc/events.rs` 的快照模式编码：
 * `message_update` 帧里带完整的 `message`。
 */
const SNAPSHOT_UPDATE = {
  type: "message_update",
  message: { kind: "assistant", content: [{ type: "text", text: "你好" }], timestamp: 1 },
  assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "你好" },
  eventType: "text_delta",
  contentIndex: 0,
  delta: "你好",
};

test("begin 不伪造 agent_start：上游自己会发，补一条就是两条", () => {
  const mapper = new RpiEventMapper({ now: () => 1 });
  assert.deepEqual(mapper.begin(), []);
  // 生命周期由上游事件翻转。
  assert.deepEqual(mapper.push({ type: "agent_start" }), [{ type: "agent_start" }]);
  assert.equal(mapper.isRunning, true);
  assert.deepEqual(mapper.push({ type: "agent_end" }), [{ type: "agent_end" }]);
  assert.equal(mapper.isRunning, false);
});

test("快照模式：message_update 的 message 原样走过去，不做二次解释", () => {
  const mapper = new RpiEventMapper({ now: () => 1 });
  mapper.begin();
  const events = mapper.push(SNAPSHOT_UPDATE);
  assert.equal(events.length, 1);
  assert.equal(events[0]!.type, "message_update");
  assert.deepEqual(events[0]!.message, SNAPSHOT_UPDATE.message);
  assert.equal(events[0]!.degraded, undefined);
});

test("紧凑增量模式：没有 message 就自己累加，并标注 degraded", () => {
  const mapper = new RpiEventMapper({ now: () => 7 });
  mapper.begin();
  const first = mapper.push({ type: "message_update", eventType: "text_delta", delta: "你" });
  const second = mapper.push({ type: "message_update", eventType: "text_delta", delta: "好" });
  assert.equal(first[0]!.degraded, true);
  assert.deepEqual((second[0]!.message as { content: unknown[] }).content, [
    { type: "text", text: "你好" },
  ]);
  // 非文本增量（thinking、tool 参数）不该被塞进正文。
  assert.deepEqual(mapper.push({ type: "message_update", eventType: "thinking_delta", delta: "…" }), []);
  // 收尾只兜底：compact-deltas 模式下把累加文本补成一条 update，不伪造 agent_end。
  const settled = mapper.settle();
  assert.deepEqual(settled.map((event) => event.type), ["message_update"]);
  assert.equal(settled[0]!.degraded, true);
  assert.deepEqual((settled[0]!.message as { content: unknown[] }).content, [
    { type: "text", text: "你好" },
  ]);
});

test("快照模式的 settle 什么都不补：正文已经由 update 交付过", () => {
  const mapper = new RpiEventMapper({ now: () => 1 });
  mapper.begin();
  mapper.push(SNAPSHOT_UPDATE);
  assert.deepEqual(mapper.settle(), []);
});

test("session_entry_committed 不在这里发 message_end：正文归宿主物化那一份", () => {
  // 曾经这里也映射成 message_end，而宿主（rpi-sessions.ts 的
  // materializeCommittedEntry）会用 get_messages 再发一次 → 前端同一条回答
  // 追加两遍，本轮用量也算成两次请求。
  const mapper = new RpiEventMapper();
  assert.deepEqual(
    mapper.push({
      type: "session_entry_committed",
      entry: { kind: "assistant", content: [{ type: "text", text: "好" }] },
      entryId: "e1",
    }),
    [],
  );
  assert.deepEqual(
    mapper.push({
      type: "session_entry_committed",
      entry: { message: { role: "user", content: "hi" } },
    }),
    [],
  );
});

test("error 帧变成 agent_error，其余帧原样透传", () => {
  const mapper = new RpiEventMapper();
  assert.deepEqual(mapper.push({ type: "error", message: "炸了" }), [
    { type: "agent_error", errorMessage: "炸了" },
  ]);
  assert.deepEqual(mapper.push({ type: "session_entry_committed" }), []);
  assert.deepEqual(mapper.push({ type: "extension_ui_request", requestId: "r1" }), [
    { type: "extension_ui_request", requestId: "r1" },
  ]);
});
