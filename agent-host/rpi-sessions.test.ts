import test from "node:test";
import assert from "node:assert/strict";
import {
  abortRpiSession,
  closeAllRpiSessions,
  closeRpiSession,
  createRpiSession,
  listRpiSessions,
  mapRpiFrameToEvent,
  readRpiEvents,
  sendRpiMessage,
} from "./rpi-sessions.ts";
import type { AgentRuntimeHost, AgentRuntimeSession } from "./runtimes/agent-runtime.ts";

/** 假 host：不碰进程，只验注册表行为（事件缓冲、续读、收尸）。 */
function fakeHost(): {
  host: AgentRuntimeHost;
  sent: string[];
  aborts: number;
  disposed: boolean;
  emit: (frame: { type: string; [key: string]: unknown }) => void;
} {
  const sent: string[] = [];
  const listeners = new Set<(frame: { type: string; [key: string]: unknown }) => void>();
  const state = { aborts: 0, disposed: false };

  const session: AgentRuntimeSession = {
    runtimeId: "rpi",
    sessionId: "fake",
    capabilities: new Set(["prompt", "abort", "events"] as const),
    sdk: null,
    sendPrompt: async (text: string) => {
      sent.push(text);
      // 实测上游：prompt 只回 accepted，生命周期与增量都是之后的事件。
      for (const listener of listeners) listener({ type: "agent_start" });
      for (const listener of listeners) {
        listener({
          type: "message_update",
          message: { kind: "assistant", content: [{ type: "text", text: "hi" }] },
          eventType: "text_delta",
        });
      }
      for (const listener of listeners) listener({ type: "agent_end" });
    },
    abort: async () => {
      state.aborts += 1;
    },
    onEvent: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose: async () => {},
  };

  const host: AgentRuntimeHost = {
    id: "rpi",
    start: async () => {},
    createSession: async () => session,
    dispose: async () => {
      state.disposed = true;
    },
  };

  return {
    host,
    sent,
    get aborts() {
      return state.aborts;
    },
    get disposed() {
      return state.disposed;
    },
    emit: (frame: { type: string; [key: string]: unknown }) => {
      for (const listener of listeners) listener(frame);
    },
  } as never;
}

test("mapRpiFrameToEvent: 文本增量摊平，其余帧原样", () => {
  assert.deepEqual(
    mapRpiFrameToEvent({ type: "message_update", eventType: "text_delta", delta: "你好" }),
    { type: "text_delta", delta: "你好", eventType: "text_delta" },
  );
  const other = mapRpiFrameToEvent({ type: "session_entry_committed", entryId: "e1" });
  assert.equal(other.type, "session_entry_committed");
  assert.equal(other.entryId, "e1");
});

test("注册表：建会话 → 发消息 → 事件按 seq 续读 → 关闭", async () => {
  const fake = fakeHost();
  const view = await createRpiSession({ cwd: "/tmp/project", sessionId: "s1", host: fake.host });
  assert.equal(view.sessionId, "s1");
  assert.equal(listRpiSessions().length, 1);

  await sendRpiMessage("s1", "你好");
  assert.deepEqual(fake.sent, ["你好"]);

  const first = readRpiEvents("s1", 0);
  // 一条 send 的顺序完全由上游事件决定：agent_start → message_update → agent_end。
  assert.deepEqual(
    first.events.map((entry) => entry.event.type),
    ["agent_start", "message_update", "agent_end"],
  );
  const update = first.events[1]!.event;
  assert.equal(update.degraded, undefined);
  assert.deepEqual((update.message as { content: unknown[] }).content, [{ type: "text", text: "hi" }]);
  assert.equal(first.lagged, false);

  // 续读：afterSeq 之后什么都没有，但 seq 水位不回退。
  const second = readRpiEvents("s1", first.seq);
  assert.equal(second.events.length, 0);
  assert.equal(second.seq, first.seq);

  await abortRpiSession("s1");
  assert.equal(fake.aborts, 1);

  await closeRpiSession("s1");
  assert.equal(listRpiSessions().length, 0);
  assert.equal(fake.disposed, true);
});

test("注册表：未知会话的读写都报 SESSION_NOT_FOUND", async () => {
  await assert.rejects(sendRpiMessage("nope", "x"), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "SESSION_NOT_FOUND");
    return true;
  });
  assert.throws(() => readRpiEvents("nope", 0), /不存在/);
  // 关一个不存在的会话是幂等的：清理路径不该因为找不到就抛。
  assert.deepEqual(await closeRpiSession("nope"), { ok: true });
});

test("注册表：事件缓冲有上限，超出后 marked lagged", async () => {
  const fake = fakeHost();
  await createRpiSession({ cwd: "/tmp/project", sessionId: "s2", host: fake.host });
  for (let index = 0; index < 2_010; index += 1) {
    fake.emit({ type: "message_update", eventType: "text_delta", delta: String(index) });
  }
  const page = readRpiEvents("s2", 0);
  assert.equal(page.seq, 2_010);
  assert.equal(page.events.length, 2_000);
  assert.equal(page.lagged, true);
  // 丢掉的是最旧的，留下来的最后一条仍然是最新那帧。
  assert.equal(page.events.at(-1)!.seq, 2_010);
  await closeAllRpiSessions();
});
