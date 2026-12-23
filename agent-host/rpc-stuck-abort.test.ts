import test from "node:test";
import assert from "node:assert/strict";
import { AgentSessionWrapper } from "./rpc-manager.ts";

type SubscribeFn = (cb: (event: unknown) => void) => () => void;

function stubInner(overrides: {
  isStreaming?: boolean;
  abort?: () => Promise<void>;
  abortBash?: () => void;
  prompt?: (msg: string, opts?: unknown) => Promise<unknown>;
  subscribe?: SubscribeFn;
} = {}) {
  return {
    sessionId: "stub",
    sessionFile: "stub.jsonl",
    isStreaming: overrides.isStreaming ?? false,
    isCompacting: false,
    autoCompactionEnabled: false,
    autoRetryEnabled: false,
    model: null,
    getContextUsage: () => null,
    agent: { state: { systemPrompt: "", thinkingLevel: "off" } },
    sessionManager: null,
    modelRuntime: { getModel: () => undefined },
    prompt: overrides.prompt ?? (() => Promise.resolve()),
    steer: () => Promise.resolve(),
    followUp: () => Promise.resolve(),
    setActiveToolsByName: () => {},
    abort: overrides.abort ?? (async () => {}),
    ...(overrides.abortBash ? { abortBash: overrides.abortBash } : {}),
    getAllTools: () => [],
    getActiveToolNames: () => [],
    subscribe: overrides.subscribe ?? ((cb: (event: unknown) => void) => { void cb; return () => {}; }),
  } as never;
}

const withTimeout = <T>(promise: Promise<T>, ms: number, label: string): Promise<T> =>
  Promise.race([
    promise,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(label + " timed out")), ms)),
  ]);

test("abort 不会因底层 abort 永不 resolve 而卡住，并会打断运行中的 bash", async () => {
  const originalWait = AgentSessionWrapper.stuckAbortWaitMs;
  AgentSessionWrapper.stuckAbortWaitMs = 60;
  try {
    let abortedBash = 0;
    const inner = stubInner({
      isStreaming: true,
      abort: () => new Promise<void>(() => {}),
      abortBash: () => { abortedBash += 1; },
    });
    const w = new AgentSessionWrapper(inner);
    w.start();
    try {
      await withTimeout(w.send({ type: "abort" }), 500, "abort command");
      assert.equal(abortedBash, 1, "abort 前必须先杀掉可能挂住的 bash 工具");
    } finally {
      await w.destroy();
    }
  } finally {
    AgentSessionWrapper.stuckAbortWaitMs = originalWait;
  }
});

test("卡死流上 abort 挂住但流随后停掉时，下一条 prompt 仍能正常投递", async () => {
  const originalSilence = AgentSessionWrapper.stuckSilenceMs;
  const originalWait = AgentSessionWrapper.stuckAbortWaitMs;
  AgentSessionWrapper.stuckSilenceMs = 0;
  AgentSessionWrapper.stuckAbortWaitMs = 60;
  try {
    const prompts: string[] = [];
    const inner = stubInner({
      isStreaming: true,
      prompt: async (message) => { prompts.push(message); },
      abort: () => {
        // 模拟真实 pi：abort() 的 waitForIdle 一直不 resolve，但流本身已经停下。
        setTimeout(() => { (inner as unknown as { isStreaming: boolean }).isStreaming = false; }, 10);
        return new Promise<void>(() => {});
      },
    });
    const w = new AgentSessionWrapper(inner);
    w.start();
    try {
      await withTimeout(w.send({ type: "prompt", message: "next" }), 1500, "prompt after abort");
      assert.deepEqual(prompts, ["next"]);
    } finally {
      await w.destroy();
    }
  } finally {
    AgentSessionWrapper.stuckSilenceMs = originalSilence;
    AgentSessionWrapper.stuckAbortWaitMs = originalWait;
  }
});

test("destroy 不会因底层 abort 挂在卡死流上而卡住", async () => {
  const originalWait = AgentSessionWrapper.stuckAbortWaitMs;
  AgentSessionWrapper.stuckAbortWaitMs = 60;
  try {
    const inner = stubInner({
      isStreaming: true,
      abort: () => new Promise<void>(() => {}),
    });
    const w = new AgentSessionWrapper(inner);
    w.start();
    await withTimeout(w.destroy(), 800, "destroy");
  } finally {
    AgentSessionWrapper.stuckAbortWaitMs = originalWait;
  }
});
