import assert from "node:assert/strict";
import test from "node:test";
import { RpiRuntimeHost, type RpiTransport } from "./rpi-runtime.ts";
import { readModelFromState } from "../rpi-sessions.ts";

function fakeTransport(overrides: Partial<RpiTransport> = {}): RpiTransport {
  return {
    start: async () => {},
    send: async () => {},
    abort: async () => {},
    getState: async () => ({ modelId: "gpt-5", provider: "openai", sessionId: "rpi-1" }),
    setModel: async (provider, modelId) => ({ provider: provider ?? null, modelId }),
    getMessages: async () => ({ messages: [] }),
    onEvent: () => () => {},
    stop: async () => {},
    handshake: null,
    ...overrides,
  } as RpiTransport;
}

test("rpi 底座声明 model 能力：切模型是原生支持，不是“不支持”", async () => {
  const host = new RpiRuntimeHost({ transport: fakeTransport() });
  await host.start();
  const session = await host.createSession({ sessionId: "rpi-1" });
  assert.equal(session.capabilities.has("model"), true);
  assert.equal(session.capabilities.has("prompt"), true);
  await host.dispose();
});

test("setModel 转发 provider/modelId，并以会话的返回值收尾", async () => {
  const calls: Array<{ provider: string | null; modelId: string }> = [];
  const host = new RpiRuntimeHost({
    transport: fakeTransport({
      setModel: async (provider, modelId) => {
        calls.push({ provider, modelId });
        // 上游会把 provider 归一化：以它回的为准。
        return { provider: "normalized", modelId };
      },
    }),
  });
  await host.start();
  const session = await host.createSession({ sessionId: "rpi-1" });
  const applied = await session.setModel!("openai", "gpt-5");
  assert.deepEqual(calls, [{ provider: "openai", modelId: "gpt-5" }]);
  assert.deepEqual(applied, { provider: "normalized", modelId: "gpt-5" });
  await host.dispose();
});

test("setModel 无 provider 时只发 modelId（上游 provider 可选）", async () => {
  const calls: Array<{ provider: string | null; modelId: string }> = [];
  const host = new RpiRuntimeHost({
    transport: fakeTransport({
      setModel: async (provider, modelId) => {
        calls.push({ provider, modelId });
        return { provider, modelId };
      },
    }),
  });
  await host.start();
  const session = await host.createSession({ sessionId: "rpi-1" });
  await session.setModel!(null, "gpt-5");
  assert.deepEqual(calls, [{ provider: null, modelId: "gpt-5" }]);
  await host.dispose();
});

test("readModelFromState 认得上游的几种字段写法", () => {
  assert.deepEqual(readModelFromState({ modelId: "gpt-5", provider: "openai" }), {
    provider: "openai",
    modelId: "gpt-5",
  });
  assert.deepEqual(readModelFromState({ model: "gpt-5" }), { provider: null, modelId: "gpt-5" });
  assert.equal(readModelFromState({}), null);
  assert.equal(readModelFromState(null), null);
  assert.equal(readModelFromState({ modelId: "  " }), null);
});
