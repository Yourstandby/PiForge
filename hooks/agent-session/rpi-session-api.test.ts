import test from "node:test";
import assert from "node:assert/strict";
import {
  abortRpiSession,
  closeRpiSession,
  ensureRpiSession,
  openRpiEventStream,
  setRpiSessionModel,
  sendRpiPrompt,
} from "./rpi-session-api.ts";

function jsonResponse(body: unknown, ok = true, status = 200): Response {
  return {
    ok,
    status,
    json: async () => body,
  } as unknown as Response;
}

test("ensureRpiSession: POST 到 /api/rpi/sessions，带上 cwd 与可选 sessionId", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return jsonResponse({ sessionId: "rpi-1", piBaseline: "1.2.0" });
  }) as unknown as typeof fetch;

  const handle = await ensureRpiSession({ cwd: "/tmp/p", sessionId: "keep-me" }, { fetchImpl });
  assert.deepEqual(handle, { sessionId: "rpi-1", piBaseline: "1.2.0", path: null, model: null });
  assert.equal(calls[0]!.url, "/api/rpi/sessions");
  assert.equal(calls[0]!.init?.method, "POST");
  assert.deepEqual(JSON.parse(String(calls[0]!.init?.body)), { cwd: "/tmp/p", sessionId: "keep-me" });

  // 不传 sessionId 时请求体里不该出现这个键（Host 会自己生成）。
  await ensureRpiSession({ cwd: "/tmp/p" }, { fetchImpl });
  assert.deepEqual(JSON.parse(String(calls[1]!.init?.body)), { cwd: "/tmp/p" });

  // resumePath：把已有会话文件交给 Host，rpi 才能接着聊。
  await ensureRpiSession({ cwd: "/tmp/p", sessionId: "s1", resumePath: "/tmp/p/s1.jsonl" }, { fetchImpl });
  assert.deepEqual(JSON.parse(String(calls[2]!.init?.body)), {
    cwd: "/tmp/p",
    sessionId: "s1",
    resumePath: "/tmp/p/s1.jsonl",
  });
});

test("ensureRpiSession: 带上 Host 报的当前模型（选择器据此显示真实模型）", async () => {
  const fetchImpl = (async () =>
    jsonResponse({
      sessionId: "rpi-1",
      piBaseline: "1.2.0",
      model: { provider: "openai", modelId: "gpt-5" },
    })) as unknown as typeof fetch;
  const handle = await ensureRpiSession({ cwd: "/tmp/p" }, { fetchImpl });
  assert.deepEqual(handle.model, { provider: "openai", modelId: "gpt-5" });
});

test("setRpiSessionModel: POST 到 /model，带上 provider/modelId", async () => {
  const calls: Array<{ url: string; method?: string; body?: string }> = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    calls.push({ url, method: init?.method, body: init?.body as string | undefined });
    return jsonResponse({ provider: "openai", modelId: "gpt-5" });
  }) as unknown as typeof fetch;
  const applied = await setRpiSessionModel("rpi-1", "openai", "gpt-5", { fetchImpl });
  assert.deepEqual(applied, { provider: "openai", modelId: "gpt-5" });
  assert.equal(calls[0]!.url, "/api/rpi/sessions/rpi-1/model");
  assert.equal(calls[0]!.method, "POST");
  assert.deepEqual(JSON.parse(String(calls[0]!.body)), { provider: "openai", modelId: "gpt-5" });

  // 没有 provider 就只发 modelId（上游 provider 可选）。
  await setRpiSessionModel("rpi-1", null, "gpt-5", { fetchImpl });
  assert.deepEqual(JSON.parse(String(calls[1]!.body)), { modelId: "gpt-5" });
});

test("ensureRpiSession: Host 报错时把错误信息当异常抛出", async () => {
  const fetchImpl = (async () =>
    jsonResponse({ error: "未找到 rpi 可执行文件" }, false, 500)) as unknown as typeof fetch;
  await assert.rejects(ensureRpiSession({ cwd: "/tmp/p" }, { fetchImpl }), /未找到 rpi 可执行文件/);
});

test("ensureRpiSession: 没返回 sessionId 就是失败，不猜测", async () => {
  const fetchImpl = (async () => jsonResponse({})) as unknown as typeof fetch;
  await assert.rejects(ensureRpiSession({ cwd: "/tmp/p" }, { fetchImpl }), /没有返回 rpi 会话 id/);
});

test("send/abort/close 打到对应方法与路径", async () => {
  const calls: Array<{ url: string; method?: string; body?: string }> = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    calls.push({ url, method: init?.method, body: init?.body as string | undefined });
    return jsonResponse({ ok: true });
  }) as unknown as typeof fetch;

  await sendRpiPrompt("rpi 1", "你好", { fetchImpl });
  await abortRpiSession("rpi 1", { fetchImpl });
  await closeRpiSession("rpi 1", { fetchImpl });

  assert.deepEqual(calls.map((call) => [call.url, call.method]), [
    ["/api/rpi/sessions/rpi%201/messages", "POST"],
    ["/api/rpi/sessions/rpi%201", "POST"],
    ["/api/rpi/sessions/rpi%201", "DELETE"],
  ]);
  assert.deepEqual(JSON.parse(String(calls[0]!.body)), { text: "你好" });
});

test("事件流：只把消息帧交给 reducer，lagged/error 走 onError", () => {
  const listeners = new Map<string, (message: unknown) => void>();
  class FakeEventSource {
    // 不用构造函数参数属性：node 的 type-stripping 不支持，测试会加载失败。
    readonly url: string;
    constructor(url: string) {
      this.url = url;
    }
    addEventListener(type: string, handler: (message: unknown) => void) {
      listeners.set(type, handler);
    }
    close() {}
  }
  const errors: string[] = [];
  const received: Array<[string, number]> = [];
  const handle = openRpiEventStream(
    "sid 1",
    (event, seq) => received.push([String(event.type), seq]),
    { EventSourceImpl: FakeEventSource as unknown as typeof EventSource, onError: (m) => errors.push(m) },
  );
  assert.equal(handle.lastSeq, 0);

  listeners.get("message")!({ data: JSON.stringify({ event: { type: "text_delta", delta: "hi" }, seq: 3 }) });
  listeners.get("message")!({ data: "not json" });
  listeners.get("message")!({ data: JSON.stringify({ event: null, seq: 4 }) });
  assert.deepEqual(received, [["text_delta", 3]]);
  assert.equal(handle.lastSeq, 3);

  listeners.get("lagged")!({ data: JSON.stringify({ seq: 9 }) });
  assert.equal(handle.lastSeq, 9);
  assert.match(String(errors[0]), /积压/);

  listeners.get("error")!({ data: JSON.stringify({ message: "泵挂了" }) });
  assert.equal(errors[1], "泵挂了");

  handle.close();
});
