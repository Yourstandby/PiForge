import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { AgentSessionWrapper, getRpcSessionRegistry, startRpcSession } from "./rpc-manager.ts";
import { PLAN_TOOLS } from "../lib/approval-policy.ts";
import { getWatchdogSnapshot, resetWatchdogForTest } from "./watchdog.ts";

type SubscribeFn = (cb: (event: unknown) => void) => () => void;

const source = readFileSync(new URL("./rpc-manager.ts", import.meta.url), "utf8");

// destroy() is async (Task B3). After mock.timers.tick() fires the idle
// timer, the destroy Promise needs a microtask cycle to settle before
// onDestroy callbacks become observable. setImmediate flushes the microtask
// queue without itself being mocked by mock.timers.
const flushMicrotasks = (): Promise<void> => new Promise((r) => setImmediate(r));

test("startRpcSession does not pass a hardcoded default tool allowlist", () => {
  assert.doesNotMatch(source, /const allCodingToolNames = \[[^\]]+\]/);
  assert.match(source, /noTools: "builtin"/);
  assert.match(source, /effectiveToolsForMode/);
  assert.match(
    source,
    /setActiveToolsByName\(canonicalToolOrder\(\[\.\.\.effectiveTools, \.\.\.inner\.getActiveToolNames\(\)\]\)\)/,
  );
});

test("startRpcSession registers desktopLtmInlineExtension", () => {
  assert.match(source, /desktopLtmInlineExtension\(\{\s*getCwd:\s*\(\)\s*=>\s*cwd\s*\}\)/);
});

test("memory is an on-demand domain: the start path no longer force-declares it", () => {
  // v0.8.3 第 3 步：memory 改成 tool_search 激活的按需域，声明集合由
  // desktop-runtime-tools 统一决定；plan 模式的只读 recall 由 PLAN_TOOLS 承担。
  assert.match(source, /const effectiveTools = effectiveToolsForMode\(agentMode, toolPreset\)/);
  assert.doesNotMatch(source, /withMemoryTools\(/);
  assert.ok(PLAN_TOOLS.includes("memory"), "plan mode keeps the read-only memory facade");
});

function makeStubInner(overrides: {
  subscribe?: SubscribeFn;
  sessionManager?: unknown;
  model?: unknown;
  agent?: unknown;
  prompt?: (msg: string, opts?: unknown) => Promise<unknown>;
  steer?: (msg: string, imgs?: unknown) => Promise<unknown>;
  followUp?: (msg: string, imgs?: unknown) => Promise<unknown>;
  setActiveToolsByName?: (names: string[]) => void;
  abort?: () => Promise<void>;
  isStreaming?: boolean;
} = {}) {
  return {
    sessionId: "stub",
    sessionFile: "stub.jsonl",
    isStreaming: overrides.isStreaming ?? false,
    isCompacting: false,
    autoCompactionEnabled: false,
    autoRetryEnabled: false,
    model: overrides.model ?? null,
    getContextUsage: () => null,
    agent: overrides.agent ?? { state: { systemPrompt: "", thinkingLevel: "off" } },
    sessionManager: overrides.sessionManager ?? null,
    modelRuntime: { getModel: () => undefined },
    prompt: overrides.prompt ?? (() => Promise.resolve()),
    steer: overrides.steer ?? (() => Promise.resolve()),
    followUp: overrides.followUp ?? (() => Promise.resolve()),
    setActiveToolsByName: overrides.setActiveToolsByName ?? (() => {}),
    abort: overrides.abort ?? (async () => {}),
    getAllTools: () => [],
    getActiveToolNames: () => [],
    subscribe: overrides.subscribe ?? ((cb: (event: unknown) => void) => { void cb; return () => {}; }),
  } as never;
}

test("Codemode mode mutates the object the SDK reads lazily", () => {
  const w = new AgentSessionWrapper(makeStubInner());
  const options: { mode: "on" | "only" } = { mode: "only" };
  w.attachCodemodeOptions(options);
  assert.equal(w.codemodeMode, "only");
  w.setCodemodeMode("on");
  // 同一个引用：SDK 的 getMode 在构建下一条请求时才读，改这里即生效。
  assert.equal(options.mode, "on");
  assert.equal(w.codemodeMode, "on");
  w.setCodemodeMode("on");
  assert.equal(options.mode, "on");
});

test("Codemode changes wait until the running turn settles", async () => {
  let receive: (event: unknown) => void = () => {};
  const inner = makeStubInner({ isStreaming: true, subscribe: cb => { receive = cb; return () => {}; } });
  const w = new AgentSessionWrapper(inner);
  w.initPolicy("full", "default", true);
  w.start();
  try {
    w.setCodemodeEnabled(false);
    assert.equal(w.modeRef.codemodeEnabled, true);
    receive({ type: "agent_settled" });
    assert.equal(w.modeRef.codemodeEnabled, false);
  } finally {
    await w.destroy();
  }
});

test("MCP resource changes reload before the next prompt and shutdown before disposal", async () => {
  const calls: string[] = [];
  const inner = Object.assign(makeStubInner({ prompt: async () => { calls.push("prompt"); } }), {
    reload: async () => { calls.push("reload"); },
    extensionRunner: { emit: async () => { calls.push("shutdown"); } },
    dispose: () => { calls.push("dispose"); },
  });
  const w = new AgentSessionWrapper(inner);
  w.start();
  w.requestResourceReload();
  await w.send({ type: "prompt", message: "test" });
  await w.destroy();
  assert.deepEqual(calls, ["reload", "prompt", "shutdown", "dispose"]);
});

test("wrapper is destroyed after 10 min of inactivity", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const w = new AgentSessionWrapper(makeStubInner());
    let destroyed = false;
    w.onDestroy(() => { destroyed = true; });
    w.start();

    mock.timers.tick(9 * 60 * 1000);
    assert.equal(destroyed, false, "should still be alive after 9 min");

    mock.timers.tick(60 * 1000);
    await flushMicrotasks();
    assert.equal(destroyed, true, "should be destroyed after 10 min");
  } finally {
    mock.timers.reset();
  }
});

test("keepAlive resets the idle timer", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const w = new AgentSessionWrapper(makeStubInner());
    let destroyed = false;
    w.onDestroy(() => { destroyed = true; });
    w.start();

    mock.timers.tick(9 * 60 * 1000);
    assert.equal(destroyed, false);

    w.keepAlive();

    mock.timers.tick(9 * 60 * 1000);
    assert.equal(destroyed, false, "should still be alive 9 min after keepAlive");

    mock.timers.tick(60 * 1000);
    await flushMicrotasks();
    assert.equal(destroyed, true, "should be destroyed 10 min after keepAlive");
  } finally {
    mock.timers.reset();
  }
});

test("events reset the idle timer (regression)", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let emittedCb: ((event: unknown) => void) | null = null;
    const inner = makeStubInner({
      subscribe: (cb) => { emittedCb = cb; return () => {}; },
    });
    const w = new AgentSessionWrapper(inner);
    let destroyed = false;
    w.onDestroy(() => { destroyed = true; });
    w.start();

    mock.timers.tick(9 * 60 * 1000);
    assert.equal(destroyed, false);

    emittedCb!({ type: "agent_start" });

    mock.timers.tick(9 * 60 * 1000);
    assert.equal(destroyed, false, "should still be alive 9 min after pi event");

    mock.timers.tick(60 * 1000);
    await flushMicrotasks();
    assert.equal(destroyed, true, "should be destroyed 10 min after last event");
  } finally {
    mock.timers.reset();
  }
});

test("keepAlive is a no-op on a destroyed wrapper", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const w = new AgentSessionWrapper(makeStubInner());
    let destroyed = false;
    w.onDestroy(() => { destroyed = true; });
    w.start();

    // Force destruction via idle timeout
    mock.timers.tick(10 * 60 * 1000);
    await flushMicrotasks();
    assert.equal(destroyed, true);

    // keepAlive after destroy must not schedule a new timer or throw.
    // If it scheduled a timer, ticking past 10 min would NOT cause
    // observable harm (the timer's destroy() is idempotent), but the
    // contract is: no-op on dead wrapper.
    w.keepAlive();
    mock.timers.tick(20 * 60 * 1000);
    await flushMicrotasks();
    // Still only one onDestroy call (the original). No error thrown.
    assert.equal(destroyed, true);
  } finally {
    mock.timers.reset();
  }
});

test("peekState does NOT reset the idle timer (regression for Task B2)", async () => {
  // Polling GET /api/sessions/[id]?includeState=1 calls peekState(). If it
  // reset the idle timer, any polling client would keep idle sessions alive
  // forever. We assert the opposite: a wrapper that has been idle for 9 min
  // is still destroyed at the 10-min mark even if peekState() was called
  // during that window.
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const w = new AgentSessionWrapper(makeStubInner());
    let destroyed = false;
    w.onDestroy(() => { destroyed = true; });
    w.start();

    mock.timers.tick(9 * 60 * 1000);
    assert.equal(destroyed, false, "should still be alive at 9 min");

    // A polling client observes state — this must NOT extend the lifetime.
    const snapshot = w.peekState();
    assert.equal(snapshot.sessionId, "stub");
    assert.equal(snapshot.isStreaming, false);

    mock.timers.tick(30 * 1000);
    assert.equal(destroyed, false, "should still be alive at 9:30 (only 30s since peek)");

    mock.timers.tick(30 * 1000);
    await flushMicrotasks();
    assert.equal(destroyed, true, "peekState must not reset the 10-min idle timer");
  } finally {
    mock.timers.reset();
  }
});

test("send({type:'get_state'}) DOES reset the idle timer (explicit control)", async () => {
  // Callers that intentionally drive the session use send(), which keeps the
  // wrapper alive. This guards the contract documented on peekState().
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const w = new AgentSessionWrapper(makeStubInner());
    let destroyed = false;
    w.onDestroy(() => { destroyed = true; });
    w.start();

    mock.timers.tick(9 * 60 * 1000);
    assert.equal(destroyed, false);

    const state = await w.send({ type: "get_state" });
    assert.equal((state as { sessionId: string }).sessionId, "stub");

    // 9 more minutes since the send() call — would cross 10 min if not reset.
    mock.timers.tick(9 * 60 * 1000);
    assert.equal(destroyed, false, "send({type:'get_state'}) should reset the idle timer");

    mock.timers.tick(60 * 1000);
    await flushMicrotasks();
    assert.equal(destroyed, true, "should be destroyed 10 min after last send");
  } finally {
    mock.timers.reset();
  }
});

test("peekState and send get_state return the same payload shape", async () => {
  const w = new AgentSessionWrapper(makeStubInner());
  const peeked = w.peekState();
  const sent = await w.send({ type: "get_state" });
  assert.deepEqual(peeked, sent, "peekState must mirror get_state payload");
});

// Defense-in-depth: if someone accidentally reintroduces resetIdleTimer into
// peekState (e.g. by copy-pasting send), this source-text assertion catches
// it at test time without needing to construct a live inner.
test("peekState source does not reference resetIdleTimer", () => {
  const peekFnMatch = source.match(/peekState\(\)[^{]*\{[\s\S]*?\n  \}/);
  assert.ok(peekFnMatch, "peekState method should exist in source");
  assert.doesNotMatch(peekFnMatch[0], /resetIdleTimer/);
});

test("fork returns {cancelled: true} for non-persisted session", async () => {
  const inner = makeStubInner({
    sessionManager: { isPersisted: () => false },
  });
  const w = new AgentSessionWrapper(inner);
  w.start();
  const result = await w.send({ type: "fork", entryId: "x" });
  assert.deepEqual(result, { cancelled: true });
});

// Task D4: fork must refuse when the underlying session file has been deleted
// (concurrent DELETE race). makeStubInner does not let callers override
// sessionFile, and mocking existsSync would require module mocking; the guard
// is a one-line stat check, so we assert on the source text (same pattern as
// the other source-contract tests in this file).
test("fork guards against deleted session file (source contract)", () => {
  assert.match(source, /import \{ existsSync \} from "fs"/);
  // The guard must sit between the isPersisted check and the entryId lookup,
  // so a racing DELETE is caught before any SessionManager.open() side effect.
  assert.match(
    source,
    /if \(!sessionManager\.isPersisted\(\)\) return \{ cancelled: true \};\s*\n\s*if \(!currentSessionFile\) throw new Error\([^)]*\);\s*\n[\s\S]*?if \(!existsSync\(currentSessionFile\)\) return \{ cancelled: true \};/
  );
});

// Task A6: fork failure must clean up the orphaned .jsonl file.
// `startRpcSession` is a same-module function that internally calls
// `createAgentSession` (from pi-coding-agent), which can't be injected via the
// stub inner, so a behavioral test that triggers its throw is infeasible without
// module mocking. We instead assert on the source text (same pattern as the
// first test in this file) that the cleanup contract is in place:
//   1. await startRpcSession is wrapped in try/catch
//   2. catch invalidates the cached path (so future lookups don't hit a dead id)
//   3. catch unlinks the orphan file (best-effort, swallows missing-file errors)
//   4. catch rethrows — the error must propagate; the old wrapper is NOT destroyed
test("fork cleans up orphan .jsonl file when startRpcSession throws (source contract)", () => {
  // The stale "next fork overwrites" rationale has been removed — the new file
  // name is a unique <timestamp>_<uuid>.jsonl and is never overwritten.
  assert.doesNotMatch(source, /next fork overwrites/);

  // unlink must be imported.
  assert.match(source, /import \{ unlink \} from "fs\/promises"/);

  // startRpcSession must be awaited inside a try block.
  assert.match(source, /try \{\s*\n\s*await startRpcSession\(/);

  // catch must best-effort unlink the orphan, then rethrow.
  assert.match(
    source,
    /await unlink\(newSessionFile\)\.catch\(\(\) => \{[^}]*\}\);\s*\n\s*throw err;/
  );

  // this.destroy() must NOT be reachable when startRpcSession throws — it lives
  // after the try/catch, so an error in the try block skips it (old wrapper
  // stays usable under the old id). destroy() is async (Task B3), so it must
  // be awaited here — the await also ensures the old wrapper is fully torn
  // down (unsubscribe + onDestroy callbacks) before send() returns.
  assert.match(source, /\}\s*\n\s*\n\s*await this\.destroy\(\);\s*\n\s*return \{ cancelled: false, newSessionId \};/);
});

// Task B3: destroy() must be async and await both the unsubscribe fn and
// onDestroy callbacks. The current pi subscribe() returns `() => void`, but
// if it ever returns an async cleanup fn (e.g. to release an underlying
// subscription), the old `this.unsubscribe?.()` without await would not wait
// for cleanup to finish before GC. Same reasoning for onDestroy callbacks —
// some may want to flush resources asynchronously.
test("destroy() awaits the unsubscribe fn and onDestroy callbacks", async () => {
  let unsubResolved = false;
  let cbResolved = false;
  // unsubscribe returns a Promise (simulates a future async cleanup fn).
  // TypeScript allows `() => Promise<void>` where `() => void` is expected.
  const unsubscribe = (): Promise<void> =>
    new Promise((resolve) =>
      setTimeout(() => {
        unsubResolved = true;
        resolve();
      }, 5)
    );
  const inner = makeStubInner({
    subscribe: () => unsubscribe as unknown as () => void,
  });
  const w = new AgentSessionWrapper(inner);
  w.start();
  w.onDestroy(
    () =>
      new Promise<void>((resolve) =>
        setTimeout(() => {
          cbResolved = true;
          resolve();
        }, 5)
      ) as unknown as void
  );

  await w.destroy();

  // Both the async unsubscribe and the async callback must have completed
  // before destroy()'s Promise resolved — that is the contract await gives us.
  assert.equal(unsubResolved, true, "destroy must await the async unsubscribe");
  assert.equal(cbResolved, true, "destroy must await async onDestroy callbacks");
  assert.equal(w.isAlive(), false);
});

test("destroy() swallows errors from the async unsubscribe (other callbacks still run)", async () => {
  // If unsubscribe throws (sync) or rejects (async), destroy must catch it
  // and continue running onDestroy callbacks — otherwise a failing
  // unsubscribe would leak the registered callbacks.
  let cbCalled = false;
  const unsubscribe = () => Promise.reject(new Error("unsubscribe boom"));
  const inner = makeStubInner({
    subscribe: () => unsubscribe as unknown as () => void,
  });
  const w = new AgentSessionWrapper(inner);
  w.start();
  w.onDestroy(() => {
    cbCalled = true;
  });

  await w.destroy();
  assert.equal(cbCalled, true, "onDestroy callbacks must run even if unsubscribe rejects");
  assert.equal(w.isAlive(), false);
});

test("destroy() is idempotent (async)", async () => {
  let cbCount = 0;
  const w = new AgentSessionWrapper(makeStubInner());
  w.onDestroy(() => {
    cbCount++;
  });
  w.start();

  await w.destroy();
  await w.destroy(); // second call must be a no-op (early return on !_alive)
  assert.equal(cbCount, 1, "onDestroy callback must fire exactly once");
  assert.equal(w.isAlive(), false);
});

test("destroy() aborts the inner agent session (M1)", async () => {
  let aborted = false;
  const inner = makeStubInner({
    abort: async () => {
      aborted = true;
    },
  });
  const w = new AgentSessionWrapper(inner);
  await w.destroy();
  assert.equal(
    aborted,
    true,
    "destroy() must terminate the inner pi agent loop so a forked/deleted session stops writing its .jsonl"
  );
});

// Source-text contract: guards all the Task B3 invariants at compile time so
// that an accidental revert (e.g. someone drops the await or the .catch on
// the idle timer) is caught without constructing a live inner.
test("destroy() source matches the Task B3 contract", () => {
  // destroy is declared `async destroy(): Promise<void>`
  assert.match(source, /async destroy\(\): Promise<void>/);
  // unsubscribe is awaited inside try/catch
  assert.match(
    source,
    /try \{\s*\n\s*await this\.unsubscribe\?\.\(\);\s*\n\s*\} catch \(err\) \{\s*\n\s*console\.error\("Error during unsubscribe:", err\);\s*\n\s*\}/
  );
  // onDestroy callbacks are awaited (so async callbacks work)
  assert.match(source, /await cb\(\)/);
  // idle timer callback must handle the now-Promise return — an unhandled
  // rejection inside setTimeout would crash the process.
  assert.match(
    source,
    /this\.destroy\(\)\.catch\(\(err\) => console\.error\("Error during idle destroy:", err\)\)/
  );
});

// ============================================================================
// Task D3: applyDeepSeekXhighWorkaround
// Isolated hack that forces state.thinkingLevel back to "xhigh" after
// setThinkingLevel clamps it to "high" for deepseek-compat models.
// ============================================================================

// The workaround is a private method; access it via a typed cast for testing.
function callDeepSeekWorkaround(w: AgentSessionWrapper, level: string): boolean {
  return (w as unknown as { applyDeepSeekXhighWorkaround(level: string): boolean })
    .applyDeepSeekXhighWorkaround(level);
}

test("applyDeepSeekXhighWorkaround: forces state.thinkingLevel back to xhigh on deepseek models", () => {
  // Simulate the post-clamp state: setThinkingLevel already ran and set "high".
  const state = { systemPrompt: "", thinkingLevel: "high" };
  const inner = makeStubInner({
    model: { id: "deepseek-reasoner", provider: "deepseek", compat: { thinkingFormat: "deepseek" } },
    agent: { state },
  });
  const w = new AgentSessionWrapper(inner);

  assert.equal(callDeepSeekWorkaround(w, "xhigh"), true);
  assert.equal(state.thinkingLevel, "xhigh", "state.thinkingLevel must be forced back to xhigh");
});

test("applyDeepSeekXhighWorkaround: no-op for non-deepseek thinking format", () => {
  const state = { systemPrompt: "", thinkingLevel: "high" };
  const inner = makeStubInner({
    model: { id: "gpt-5", provider: "openai", compat: { thinkingFormat: "openai" } },
    agent: { state },
  });
  const w = new AgentSessionWrapper(inner);

  assert.equal(callDeepSeekWorkaround(w, "xhigh"), false);
  assert.equal(state.thinkingLevel, "high", "state.thinkingLevel must not change for non-deepseek");
});

test("applyDeepSeekXhighWorkaround: no-op when level is not xhigh", () => {
  const state = { systemPrompt: "", thinkingLevel: "high" };
  const inner = makeStubInner({
    model: { id: "deepseek-reasoner", provider: "deepseek", compat: { thinkingFormat: "deepseek" } },
    agent: { state },
  });
  const w = new AgentSessionWrapper(inner);

  assert.equal(callDeepSeekWorkaround(w, "high"), false);
  assert.equal(state.thinkingLevel, "high", "state.thinkingLevel must not change for non-xhigh levels");
});

test("applyDeepSeekXhighWorkaround: no-op when model has no compat field", () => {
  const state = { systemPrompt: "", thinkingLevel: "high" };
  const inner = makeStubInner({
    model: { id: "plain-model", provider: "p" },
    agent: { state },
  });
  const w = new AgentSessionWrapper(inner);

  assert.equal(callDeepSeekWorkaround(w, "xhigh"), false);
  assert.equal(state.thinkingLevel, "high", "state.thinkingLevel must not change when compat is absent");
});

test("applyDeepSeekXhighWorkaround: no-op when agent.state is missing", () => {
  const inner = makeStubInner({
    model: { id: "deepseek-reasoner", provider: "deepseek", compat: { thinkingFormat: "deepseek" } },
    agent: { state: undefined },
  });
  const w = new AgentSessionWrapper(inner);

  assert.equal(callDeepSeekWorkaround(w, "xhigh"), false);
});

test("applyDeepSeekXhighWorkaround: no-op when model is null (default stub)", () => {
  const inner = makeStubInner(); // model defaults to null
  const w = new AgentSessionWrapper(inner);

  assert.equal(callDeepSeekWorkaround(w, "xhigh"), false);
});

// ============================================================================
// Task D5: agent_error emission on prompt/steer failures
// Pi-side failures used to only hit console.error (prompt) or only surface
// via the HTTP response (steer/follow_up), leaving the client UI hanging
// in agentRunning=true because no agent_end would ever arrive. These cases
// now also emit an `agent_error` SSE event so the client can reset state.
// ============================================================================

test("prompt failure emits agent_error to all listeners", async () => {
  const events: unknown[] = [];
  const inner = makeStubInner({
    prompt: () => Promise.reject(new Error("prompt boom")),
  });
  const w = new AgentSessionWrapper(inner);
  w.onEvent((e) => { events.push(e); });
  w.start();

  // prompt is fire-and-forget; send() returns before the rejection settles.
  await w.send({ type: "prompt", message: "hi" });
  await flushMicrotasks();

  assert.equal(events.length, 1);
  assert.deepEqual(events[0], { type: "agent_error", errorMessage: "prompt boom" });
});

test("steer failure emits agent_error and rethrows", async () => {
  const events: unknown[] = [];
  const inner = makeStubInner({
    steer: () => Promise.reject(new Error("steer boom")),
  });
  const w = new AgentSessionWrapper(inner);
  w.onEvent((e) => { events.push(e); });
  w.start();

  await assert.rejects(w.send({ type: "steer", message: "hi" }), /steer boom/);

  assert.equal(events.length, 1);
  assert.deepEqual(events[0], { type: "agent_error", errorMessage: "steer boom" });
});

test("follow_up dispatches immediately when the final settled event already passed", async () => {
  const events: Array<{ type?: string; items?: unknown[] }> = [];
  const prompts: string[] = [];
  const inner = makeStubInner({
    isStreaming: false,
    prompt: async (message) => {
      prompts.push(message);
    },
  });
  const w = new AgentSessionWrapper(inner);
  w.onEvent((event) => { events.push(event); });
  w.start();

  const snapshot = await w.send({ type: "follow_up", message: "hi" }) as {
    items: Array<{ message: string }>;
  };

  assert.deepEqual(prompts, ["hi"]);
  assert.deepEqual(snapshot.items, []);
  assert.equal(events.filter((event) => event.type === "follow_up_queue_update").length, 2);
  const lastQueue = [...events].reverse().find((event) => event.type === "follow_up_queue_update");
  assert.deepEqual(lastQueue?.items, []);
  await w.destroy();
});

test("queued follow-up dispatch names the message so the UI can show it before echo", async () => {
  const events: Array<{ type?: string; [key: string]: unknown }> = [];
  const inner = makeStubInner({ isStreaming: false, prompt: async () => {} });
  const w = new AgentSessionWrapper(inner);
  w.onEvent((event) => { events.push(event); });
  w.start();

  await w.send({ type: "follow_up", message: "later", clientMessageId: "c-1" });

  const dispatched = events.find((event) => event.type === "follow_up_dispatched");
  assert.equal(dispatched?.message, "later");
  assert.equal(dispatched?.clientMessageId, "c-1");
  assert.ok(typeof dispatched?.id === "string" && dispatched.id.length > 0, "要带上队列项 id");
  const queueIdx = events.findLastIndex((event) => event.type === "follow_up_queue_update");
  const dispatchedIdx = events.findIndex((event) => event.type === "follow_up_dispatched");
  assert.ok(queueIdx !== -1 && queueIdx < dispatchedIdx, "队列快照先到、派发通知后到");
  await w.destroy();
});

test("follow_up waits for the pending settled boundary after agent_end", async () => {
  let emitInner: ((event: unknown) => void) | null = null;
  const prompts: string[] = [];
  const inner = makeStubInner({
    isStreaming: true,
    sessionManager: {
      getBranch: () => [],
      getHeader: () => ({ cwd: "D:/project" }),
    },
    subscribe: (cb) => {
      emitInner = cb;
      return () => {};
    },
    prompt: async (message) => {
      prompts.push(message);
    },
  });
  const w = new AgentSessionWrapper(inner);
  w.start();
  const emit = (event: unknown) => {
    const listener = emitInner as ((value: unknown) => void) | null;
    assert.ok(listener);
    listener(event);
  };

  emit({ type: "agent_end", messages: [] });
  (inner as unknown as { isStreaming: boolean }).isStreaming = false;
  const queued = await w.send({ type: "follow_up", message: "after" }) as { items: unknown[] };
  assert.equal(queued.items.length, 1);
  assert.deepEqual(prompts, []);

  emit({ type: "agent_settled" });
  await flushMicrotasks();
  assert.deepEqual(prompts, ["after"]);
  await w.destroy();
});

test("agent_end without agent_settled is settled by the silence watchdog", async () => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const originalSilence = AgentSessionWrapper.settleSilenceMs;
  AgentSessionWrapper.settleSilenceMs = 0;
  try {
    const events: Array<{ type?: string }> = [];
    const prompts: string[] = [];
    let emitInner: ((event: unknown) => void) | null = null;
    const inner = makeStubInner({
      isStreaming: true,
      sessionManager: {
        getBranch: () => [],
        getHeader: () => ({ cwd: "D:/project" }),
      },
      subscribe: (cb) => {
        emitInner = cb;
        return () => {};
      },
      prompt: async (message) => {
        prompts.push(message);
      },
    });
    const w = new AgentSessionWrapper(inner);
    w.onEvent((event) => { events.push(event as { type?: string }); });
    w.start();

    emitInner!({ type: "agent_end", messages: [] });
    assert.equal(
      events.some((event) => event.type === "agent_end"),
      false,
      "agent_end stays held until the settled boundary",
    );

    // 队列里排一条；settled 丢了就没人 drain，这条会永远卡住。
    const queued = await w.send({ type: "follow_up", message: "stuck" }) as { items: unknown[] };
    assert.equal(queued.items.length, 1);
    assert.deepEqual(prompts, []);

    (inner as unknown as { isStreaming: boolean }).isStreaming = false;
    mock.timers.tick(1000);
    await flushMicrotasks();

    assert.ok(
      events.some((event) => event.type === "agent_end"),
      "watchdog releases the held agent_end so the client stops spinning",
    );
    assert.deepEqual(prompts, ["stuck"]);
    await w.destroy();
  } finally {
    AgentSessionWrapper.settleSilenceMs = originalSilence;
    mock.timers.reset();
  }
});

test("queued follow-ups are reordered and dispatched one at each settled boundary", async () => {
  let emitInner: ((event: unknown) => void) | null = null;
  const prompts: string[] = [];
  const events: Array<{ type?: string }> = [];
  const inner = makeStubInner({
    isStreaming: true,
    sessionManager: {
      getBranch: () => [],
      getHeader: () => ({ cwd: "D:/project" }),
    },
    subscribe: (cb) => {
      emitInner = cb;
      return () => {};
    },
    prompt: async (message) => {
      prompts.push(message);
    },
  });
  const w = new AgentSessionWrapper(inner);
  w.onEvent((event) => events.push(event));
  w.start();
  const emit = (event: unknown) => {
    const listener = emitInner as ((value: unknown) => void) | null;
    assert.ok(listener);
    listener(event);
  };

  const first = await w.send({ type: "follow_up", message: "A" }) as {
    revision: number;
    items: Array<{ id: string }>;
  };
  const second = await w.send({ type: "follow_up", message: "B" }) as {
    revision: number;
    items: Array<{ id: string }>;
  };
  await w.send({
    type: "reorder_follow_ups",
    orderedIds: [second.items[1].id, first.items[0].id],
    expectedRevision: second.revision,
  });

  emit({ type: "agent_end", messages: [] });
  assert.equal(events.some((event) => event.type === "agent_end"), false);
  emit({ type: "agent_settled" });
  await flushMicrotasks();
  assert.deepEqual(prompts, ["B"]);

  emit({ type: "agent_end", messages: [] });
  emit({ type: "agent_settled" });
  await flushMicrotasks();
  assert.deepEqual(prompts, ["B", "A"]);

  emit({ type: "agent_end", messages: [] });
  emit({ type: "agent_settled" });
  await flushMicrotasks();
  // 每一轮都要把 agent_end 送到前端（包括队列非空的那几轮），
  // 否则 UI 会一直卡在 agentRunning，排队的消息看起来从没发出去。
  assert.equal(events.filter((event) => event.type === "agent_end").length, 3);
  await w.destroy();
});

test("removing a queued follow-up dequeues it in the host and the snapshot sticks", async () => {
  let emitInner: ((event: unknown) => void) | null = null;
  const prompts: string[] = [];
  const events: Array<{ type?: string; items?: Array<{ id: string; message: string }> }> = [];
  const inner = makeStubInner({
    isStreaming: true,
    sessionManager: {
      getBranch: () => [],
      getHeader: () => ({ cwd: "D:/project" }),
    },
    subscribe: (cb) => {
      emitInner = cb;
      return () => {};
    },
    prompt: async (message) => {
      prompts.push(message);
    },
  });
  const w = new AgentSessionWrapper(inner);
  w.onEvent((event) => events.push(event as (typeof events)[number]));
  w.start();
  const emit = (event: unknown) => {
    const listener = emitInner as ((value: unknown) => void) | null;
    assert.ok(listener);
    listener(event);
  };

  const first = await w.send({ type: "follow_up", message: "drop me" }) as {
    revision: number;
    items: Array<{ id: string }>;
  };
  const second = await w.send({ type: "follow_up", message: "keep me" }) as {
    revision: number;
    items: Array<{ id: string }>;
  };

  await assert.rejects(
    () => w.send({ type: "remove_follow_up", id: first.items[0].id, expectedRevision: first.revision - 1 }),
    /queue changed/i,
  );

  const snapshot = await w.send({
    type: "remove_follow_up",
    id: first.items[0].id,
    expectedRevision: second.revision,
  }) as { items: Array<{ message: string }> };
  assert.deepEqual(snapshot.items.map((item) => item.message), ["keep me"]);

  const lastQueueEvent = [...events].reverse().find((event) => event.type === "follow_up_queue_update");
  assert.deepEqual(lastQueueEvent?.items?.map((item) => item.message), ["keep me"]);

  emit({ type: "agent_end", messages: [] });
  emit({ type: "agent_settled" });
  await flushMicrotasks();
  assert.deepEqual(prompts, ["keep me"]);
  await w.destroy();
});

test("updating a queued follow-up edits it in place instead of delete+requeue", async () => {
  let emitInner: ((event: unknown) => void) | null = null;
  const events: Array<{ type?: string; items?: Array<{ message: string }> }> = [];
  const inner = makeStubInner({
    isStreaming: true,
    sessionManager: {
      getBranch: () => [],
      getHeader: () => ({ cwd: "D:/project" }),
    },
    subscribe: (cb) => {
      emitInner = cb;
      return () => {};
    },
    prompt: async () => {},
  });
  const w = new AgentSessionWrapper(inner);
  w.onEvent((event) => events.push(event as (typeof events)[number]));
  w.start();
  assert.ok(emitInner);

  const first = await w.send({ type: "follow_up", message: "A" }) as {
    revision: number;
    items: Array<{ id: string }>;
  };
  const second = await w.send({ type: "follow_up", message: "B" }) as {
    revision: number;
    items: Array<{ id: string }>;
  };

  await assert.rejects(
    () =>
      w.send({
        type: "update_follow_up",
        id: first.items[0].id,
        message: "A2",
        expectedRevision: first.revision - 1,
      }),
    /queue changed/i,
  );

  const snapshot = await w.send({
    type: "update_follow_up",
    id: first.items[0].id,
    message: "  A2  ",
    expectedRevision: second.revision,
  }) as { revision: number; items: Array<{ message: string }> };
  // 就地改：位置不变、内容裁掉首尾空白。
  assert.deepEqual(snapshot.items.map((item) => item.message), ["A2", "B"]);
  const lastQueueEvent = [...events].reverse().find((event) => event.type === "follow_up_queue_update");
  assert.deepEqual(lastQueueEvent?.items?.map((item) => item.message), ["A2", "B"]);

  await assert.rejects(
    () =>
      w.send({
        type: "update_follow_up",
        id: first.items[0].id,
        message: "   ",
        expectedRevision: snapshot.revision,
      }),
    /must not be empty/i,
  );

  await w.destroy();
});

test("expediting a queued follow-up aborts the running loop, then dispatches it", async () => {
  let emitInner: ((event: unknown) => void) | null = null;
  const aborts: number[] = [];
  const steered: string[] = [];
  const prompts: string[] = [];
  const box: { inner?: { isStreaming: boolean } } = {};
  const inner = makeStubInner({
    isStreaming: true,
    sessionManager: {
      getBranch: () => [],
      getHeader: () => ({ cwd: "D:/project" }),
    },
    subscribe: (cb) => {
      emitInner = cb;
      return () => {};
    },
    abort: async () => {
      aborts.push(1);
      if (box.inner) box.inner.isStreaming = false;
    },
    steer: async (message: string) => {
      steered.push(message);
    },
    prompt: async (message: string) => {
      prompts.push(message);
    },
  });
  box.inner = inner as unknown as { isStreaming: boolean };
  const w = new AgentSessionWrapper(inner);
  const events: Array<{ type?: string; message?: string; clientMessageId?: string }> = [];
  w.onEvent((event) => { events.push(event as (typeof events)[number]); });
  w.start();
  assert.ok(emitInner);

  const first = await w.send({ type: "follow_up", message: "skip ahead", clientMessageId: "c-skip" }) as {
    revision: number;
    items: Array<{ id: string }>;
  };

  const snapshot = await w.send({
    type: "expedite_follow_up",
    id: first.items[0].id,
    expectedRevision: first.revision,
  }) as { items: Array<{ message: string }> };

  assert.equal(aborts.length, 1, "立即发送必须先打断当前这一轮");
  assert.deepEqual(steered, [], "长工具下 steer 会等到工具跑完，不能再走它");
  assert.deepEqual(prompts, ["skip ahead"], "abort 完立刻把这条作为新一轮发出去");
  assert.deepEqual(snapshot.items, [], "立刻发送的那条必须从队列里出队");

  // 立即发送也要通知前端补气泡，否则只能等回显（迟到/被重载覆盖就整条消失）。
  const dispatched = events.filter((event) => event.type === "follow_up_dispatched");
  assert.equal(dispatched.length, 1, "steer 成功一次只发一条派发通知");
  assert.equal(dispatched[0].message, "skip ahead");
  assert.equal(dispatched[0].clientMessageId, "c-skip");

  await w.destroy();
});

test("a queued follow-up that fails to expedite returns to its original slot", async () => {
  let emitInner: ((event: unknown) => void) | null = null;
  const inner = makeStubInner({
    isStreaming: false,
    sessionManager: {
      getBranch: () => [],
      getHeader: () => ({ cwd: "D:/project" }),
    },
    subscribe: (cb) => {
      emitInner = cb;
      return () => {};
    },
    prompt: async () => {
      throw new Error("prompt boom");
    },
  });
  const w = new AgentSessionWrapper(inner);
  const events: Array<{ type?: string; items?: Array<{ message: string }> }> = [];
  w.onEvent((event) => events.push(event as (typeof events)[number]));
  w.start();
  assert.ok(emitInner);

  // isStreaming=false 时 follow_up 会被立刻派发，这里先造出「队列里真有两条」的状态。
  const inner2 = inner as unknown as { isStreaming: boolean };
  inner2.isStreaming = true;
  const first = await w.send({ type: "follow_up", message: "keep me" }) as {
    revision: number;
    items: Array<{ id: string }>;
  };
  const second = await w.send({ type: "follow_up", message: "send me now" }) as {
    revision: number;
    items: Array<{ id: string }>;
  };
  inner2.isStreaming = false;

  await w.send({
    type: "expedite_follow_up",
    id: second.items[1].id,
    expectedRevision: second.revision,
  });
  await flushMicrotasks();

  const lastQueueEvent = [...events].reverse().find((event) => event.type === "follow_up_queue_update");
  assert.deepEqual(
    lastQueueEvent?.items?.map((item) => item.message),
    ["keep me", "send me now"],
    "开新一轮失败要把消息按原位置放回队列",
  );
  // 空闲路径的 prompt 失败是异步才知道的：先发派发通知，失败后靠恢复原位的队列快照撤回气泡。
  const dispatched = events.find((event) => event.type === "follow_up_dispatched") as unknown as
    | { id?: string }
    | undefined;
  assert.ok(dispatched?.id, "派发通知要先发，前端立刻补气泡");
  assert.ok(
    lastQueueEvent?.items?.some((item) => (item as { id?: string }).id === dispatched.id),
    "失败回滚的队列快照要带回同一条 id，前端才能把刚补的气泡撤掉"
  );

  await w.destroy();
});

test("派发后已回显的消息不再放回队列（重试会在会话里多出第二条「你」）", async () => {
  let emitInner: ((event: unknown) => void) | null = null;
  const prompts: string[] = [];
  const inner = makeStubInner({
    isStreaming: false,
    sessionManager: {
      getBranch: () => [],
      getHeader: () => ({ cwd: "D:/project" }),
    },
    subscribe: (cb) => {
      emitInner = cb;
      return () => {};
    },
    prompt: async (message: string) => {
      prompts.push(message);
      // 模拟 pi 已经落盘回显这条 user 消息，随后这一轮才报错。
      emitInner?.({
        type: "message_end",
        message: { role: "user", content: [{ type: "text", text: message }] },
      });
      throw new Error("model boom");
    },
  });
  const w = new AgentSessionWrapper(inner);
  const events: Array<{ type?: string; items?: Array<{ message: string }> }> = [];
  w.onEvent((event) => events.push(event as (typeof events)[number]));
  w.start();
  assert.ok(emitInner);

  await w.send({ type: "follow_up", message: "already landed", clientMessageId: "c-landed" });
  await flushMicrotasks();

  assert.deepEqual(prompts, ["already landed"]);
  const lastQueue = [...events].reverse().find((event) => event.type === "follow_up_queue_update");
  assert.deepEqual(lastQueue?.items?.map((item) => item.message), [], "已回显就不能放回队列");
  await w.destroy();
});

test("长回合（超过待回显 TTL）后回显才到也不会被误判没落盘", async () => {
  let emitInner: ((event: unknown) => void) | null = null;
  const inner = makeStubInner({
    isStreaming: false,
    sessionManager: {
      getBranch: () => [],
      getHeader: () => ({ cwd: "D:/project" }),
    },
    subscribe: (cb) => {
      emitInner = cb;
      return () => {};
    },
    prompt: async (message: string) => {
      // 模拟这一轮跑了 11 分钟（待回显凭据 TTL 10 分钟）后才回显并报错。
      emitInner?.({
        type: "message_end",
        message: { role: "user", content: [{ type: "text", text: message }] },
      });
      throw new Error("model boom");
    },
  });
  const w = new AgentSessionWrapper(inner);
  const events: Array<{ type?: string; items?: Array<{ message: string }> }> = [];
  w.onEvent((event) => events.push(event as (typeof events)[number]));
  w.start();
  assert.ok(emitInner);

  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 11 * 60_000;
    await w.send({ type: "follow_up", message: "slow turn", clientMessageId: "c-slow" });
    await flushMicrotasks();
  } finally {
    Date.now = realNow;
  }

  const lastQueue = [...events].reverse().find((event) => event.type === "follow_up_queue_update");
  assert.deepEqual(
    lastQueue?.items?.map((item) => item.message),
    [],
    "回显认领不能被 TTL 抢跑：已落盘的消息不能再放回队列",
  );
  await w.destroy();
});

test("流式没被 abort 停住时：立即发送把消息留在队首等待，不假装投递中", async () => {
  let emitInner: ((event: unknown) => void) | null = null;
  let steerCalls = 0;
  const inner = makeStubInner({
    isStreaming: true,
    sessionManager: {
      getBranch: () => [],
      getHeader: () => ({ cwd: "D:/project" }),
    },
    subscribe: (cb) => {
      emitInner = cb;
      return () => {};
    },
    steer: async () => {
      steerCalls += 1;
    },
  });
  const w = new AgentSessionWrapper(inner);
  const events: Array<{ type?: string; items?: Array<{ message: string }> }> = [];
  w.onEvent((event) => events.push(event as (typeof events)[number]));
  w.start();
  assert.ok(emitInner);

  const first = (await w.send({ type: "follow_up", message: "try now" })) as {
    revision: number;
    items: Array<{ id: string }>;
  };

  const snap = (await w.send({
    type: "expedite_follow_up",
    id: first.items[0].id,
    expectedRevision: first.revision,
  })) as { items: Array<{ message: string }> };

  assert.deepEqual(
    snap.items.map((item) => item.message),
    ["try now"],
    "没停住就留在队首等流结束后派发，消息不能丢",
  );
  assert.equal(steerCalls, 0, "不再 steer 进长工具队列");
  assert.equal(
    events.some((event) => event.type === "follow_up_dispatched"),
    false,
    "还没真正派发就不能通知前端转成投递中",
  );

  await w.destroy();
});

test("上一轮的 agent_end 还没收尾时，立即发送把消息提到队首等收尾派发", async () => {
  let emitInner: ((event: unknown) => void) | null = null;
  const inner = makeStubInner({
    isStreaming: true,
    sessionManager: {
      getBranch: () => [],
      getHeader: () => ({ cwd: "D:/project" }),
    },
    subscribe: (cb) => {
      emitInner = cb;
      return () => {};
    },
    prompt: async () => {},
  });
  const w = new AgentSessionWrapper(inner);
  const events: Array<{ type?: string; items?: Array<{ message: string }> }> = [];
  w.onEvent((event) => events.push(event as (typeof events)[number]));
  w.start();
  assert.ok(emitInner);

  const first = (await w.send({ type: "follow_up", message: "later" })) as {
    revision: number;
    items: Array<{ id: string }>;
  };
  const second = (await w.send({ type: "follow_up", message: "me next" })) as {
    revision: number;
    items: Array<{ id: string }>;
  };
  assert.ok(first.items.length === 1);

  // 这一轮的 agent_end 已在路上（pendingAgentEnd），循环却已经空闲：
  // 此时开新 prompt 会被拒收并让队列卡死，正确动作是提到队首等 settled 派发。
  const emit = emitInner as ((event: unknown) => void) | null;
  assert.ok(emit);
  emit({ type: "agent_end", messages: [] });
  (inner as unknown as { isStreaming: boolean }).isStreaming = false;

  const snapshot = (await w.send({
    type: "expedite_follow_up",
    id: second.items[1].id,
    expectedRevision: second.revision,
  })) as { items: Array<{ message: string }> };

  assert.deepEqual(
    snapshot.items.map((item) => item.message),
    ["me next", "later"],
    "立即发送的那条要排到队首",
  );

  await w.destroy();
});

test("扩展 UI 对话框挂起会通知看门狗进入等用户状态", () => {
  assert.match(source, /noteUserWaiting\(inner\.sessionId as string, count > 0\)/);
  const bridge = readFileSync(new URL("./extension-ui-bridge.ts", import.meta.url), "utf8");
  assert.match(bridge, /onPendingChange/);
  assert.match(bridge, /notifyPending\(\)/);
});

test("abort 后看门狗任务立刻收尾（不给会话留红灯）", async () => {
  resetWatchdogForTest({ enabled: true });
  try {
    let emitInner: ((event: unknown) => void) | null = null;
    const inner = makeStubInner({
      isStreaming: true,
      sessionManager: {
        getBranch: () => [],
        getHeader: () => ({ cwd: "D:/project" }),
      },
      subscribe: (cb) => {
        emitInner = cb;
        return () => {};
      },
    });
    const w = new AgentSessionWrapper(inner);
    w.start();
    emitInner!({ type: "agent_start" });
    const running = getWatchdogSnapshot().tasks.find((task) => task.status === "running");
    assert.ok(running, "agent_start 后应有活跃任务");
    await w.send({ type: "abort" });
    const after = getWatchdogSnapshot().tasks.find((task) => task.taskId === running.taskId);
    assert.equal(after?.status, "completed", "用户结束这一轮后看门狗任务要收尾");
    await w.destroy();
  } finally {
    resetWatchdogForTest();
  }
});

test("abort 之后再排队：settled 依然会派发这条消息（不留死队列）", async () => {
  let emitInner: ((event: unknown) => void) | null = null;
  const prompts: string[] = [];
  const inner = makeStubInner({
    isStreaming: true,
    sessionManager: {
      getBranch: () => [],
      getHeader: () => ({ cwd: "D:/project" }),
    },
    subscribe: (cb) => {
      emitInner = cb;
      return () => {};
    },
    prompt: async (message) => {
      prompts.push(message);
    },
  });
  const w = new AgentSessionWrapper(inner);
  w.start();
  const emit = (event: unknown) => {
    const listener = emitInner as ((value: unknown) => void) | null;
    assert.ok(listener);
    listener(event);
  };

  // 用户终止这一轮：宿主会挂上「settled 时别抢跑」的标记。
  await w.send({ type: "abort" });
  const queued = (await w.send({ type: "follow_up", message: "after abort" })) as {
    items: Array<{ message: string }>;
  };
  assert.equal(queued.items.length, 1);

  emit({ type: "agent_end", messages: [] });
  (inner as unknown as { isStreaming: boolean }).isStreaming = false;
  emit({ type: "agent_settled" });
  await flushMicrotasks();

  assert.deepEqual(prompts, ["after abort"], "终止时挂的标记不许把后来排的这条吞掉");
  await w.destroy();
});

test("abort 只判死停止前登记的发送：abort 在途时新发的消息不被误报未送达", async () => {
  let releaseAbort: (() => void) | null = null;
  const inner = makeStubInner({
    isStreaming: false,
    sessionManager: {
      getBranch: () => [],
      getHeader: () => ({ cwd: "D:/project" }),
    },
    prompt: async () => {},
    abort: () => {
      if (releaseAbort) return Promise.resolve();
      return new Promise<void>((resolve) => {
        releaseAbort = resolve;
      });
    },
  });
  const w = new AgentSessionWrapper(inner);
  w.start();
  const events: Array<{ type?: string; clientMessageId?: string; state?: string }> = [];
  w.onEvent((e) => events.push(e as { type?: string; clientMessageId?: string; state?: string }));

  await w.send({ type: "prompt", message: "old", clientMessageId: "old-id" });
  // 让 old 的 sentAt 严格早于 abortStartedAt，避免同一毫秒撞车。
  await new Promise((resolve) => setTimeout(resolve, 5));

  (inner as unknown as { isStreaming: boolean }).isStreaming = true;
  const aborting = w.send({ type: "abort" });
  await flushMicrotasks();
  assert.ok(releaseAbort, "abort 应停在等待底层停流");

  (inner as unknown as { isStreaming: boolean }).isStreaming = false;
  await w.send({ type: "prompt", message: "new", clientMessageId: "new-id" });

  (releaseAbort as unknown as () => void)();
  await aborting;

  const lost = events.filter((e) => e.type === "delivery_state" && e.state === "lost");
  assert.deepEqual(
    lost.map((e) => e.clientMessageId),
    ["old-id"],
    "停止前登记的发送判死；abort 在途时新发的那条不能被一起误杀",
  );
  await w.destroy();
});

test("abort 后对排队消息点立即发送：settled 一到立刻派发，不被抑制标记压住", async () => {
  let emitInner: ((event: unknown) => void) | null = null;
  const prompts: string[] = [];
  const inner = makeStubInner({
    isStreaming: true,
    sessionManager: {
      getBranch: () => [],
      getHeader: () => ({ cwd: "D:/project" }),
    },
    subscribe: (cb) => {
      emitInner = cb;
      return () => {};
    },
    prompt: async (message) => {
      prompts.push(message);
    },
  });
  const w = new AgentSessionWrapper(inner);
  w.start();
  const emit = (event: unknown) => {
    const listener = emitInner as ((value: unknown) => void) | null;
    assert.ok(listener);
    listener(event);
  };

  const queued = (await w.send({ type: "follow_up", message: "queued" })) as {
    revision: number;
    items: Array<{ id: string }>;
  };
  const itemId = queued.items[0].id;

  await w.send({ type: "abort" });
  emit({ type: "agent_end", messages: [] });
  (inner as unknown as { isStreaming: boolean }).isStreaming = false;
  await w.send({
    type: "expedite_follow_up",
    id: itemId,
    expectedRevision: queued.revision,
  });

  emit({ type: "agent_settled" });
  await flushMicrotasks();

  assert.deepEqual(prompts, ["queued"], "立即发送后 settled 应直接派发，不再等兜底重排");
  await w.destroy();
});

test("abort 在途时立即发送：消息留在队列里，不 steer 进将被丢弃的流", async () => {
  let releaseAbort: (() => void) | null = null;
  let steerCalls = 0;
  const inner = makeStubInner({
    isStreaming: true,
    sessionManager: {
      getBranch: () => [],
      getHeader: () => ({ cwd: "D:/project" }),
    },
    steer: async () => {
      steerCalls += 1;
    },
    abort: () => {
      if (releaseAbort) return Promise.resolve();
      return new Promise<void>((resolve) => {
        releaseAbort = resolve;
      });
    },
  });
  const w = new AgentSessionWrapper(inner);
  w.start();
  const queued = (await w.send({ type: "follow_up", message: "queued" })) as {
    revision: number;
    items: Array<{ id: string }>;
  };
  const itemId = queued.items[0].id;
  const aborting = w.send({ type: "abort" });
  await flushMicrotasks();

  const snap = (await w.send({
    type: "expedite_follow_up",
    id: itemId,
    expectedRevision: queued.revision,
  })) as { items: Array<{ id: string }> };
  assert.deepEqual(
    snap.items.map((i) => i.id),
    [itemId],
    "abort 在途时立即发送必须把消息留在队列里",
  );
  assert.equal(steerCalls, 0, "不能 steer 进马上被 abort 清空的队列");

  (releaseAbort as unknown as () => void)();
  await aborting;
  await w.destroy();
});

test("兜底重排撞上仍在流式只重新排队，空闲后照样派发（消息不晾死）", async () => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  try {
    let emitInner: ((event: unknown) => void) | null = null;
    const prompts: string[] = [];
    let attempts = 0;
    const inner = makeStubInner({
      isStreaming: true,
      sessionManager: {
        getBranch: () => [],
        getHeader: () => ({ cwd: "D:/project" }),
      },
      subscribe: (cb) => {
        emitInner = cb;
        return () => {};
      },
      prompt: async (message) => {
        attempts += 1;
        if (attempts === 1) throw new Error("Session is streaming");
        prompts.push(message);
      },
    });
    const w = new AgentSessionWrapper(inner);
    w.onEvent(() => {});
    w.start();
    const emit = (event: unknown) => {
      const listener = emitInner as ((value: unknown) => void) | null;
      assert.ok(listener);
      listener(event);
    };

    emit({ type: "agent_end", messages: [] });
    const queued = (await w.send({ type: "follow_up", message: "keep me" })) as {
      items: Array<{ message: string }>;
    };
    assert.equal(queued.items.length, 1);

    (inner as unknown as { isStreaming: boolean }).isStreaming = false;
    emit({ type: "agent_settled" });
    await flushMicrotasks();
    // 这一次派发被宿主拒收：消息必须回到队列，并安排好兜底重排。
    assert.deepEqual(prompts, []);

    // 兜底重排到点时这一轮又跑起来了：只重新排队，不计失败次数、也不放弃。
    (inner as unknown as { isStreaming: boolean }).isStreaming = true;
    mock.timers.tick(AgentSessionWrapper.queuedDispatchRetryDelayMs);
    assert.deepEqual(prompts, []);

    (inner as unknown as { isStreaming: boolean }).isStreaming = false;
    mock.timers.tick(AgentSessionWrapper.maxQueuedDispatchRetryDelayMs);
    await flushMicrotasks();

    assert.deepEqual(prompts, ["keep me"], "空闲后兜底重排必须真的把这条发出去");
    await w.destroy();
  } finally {
    mock.timers.reset();
  }
});

test("派发连续失败也不静默放弃排队消息", async () => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  try {
    let emitInner: ((event: unknown) => void) | null = null;
    const prompts: string[] = [];
    let attempts = 0;
    const inner = makeStubInner({
      isStreaming: false,
      sessionManager: {
        getBranch: () => [],
        getHeader: () => ({ cwd: "D:/project" }),
      },
      subscribe: (cb) => {
        emitInner = cb;
        return () => {};
      },
      prompt: async (message) => {
        attempts += 1;
        if (attempts <= 3) throw new Error("boom");
        prompts.push(message);
      },
    });
    const w = new AgentSessionWrapper(inner);
    w.onEvent(() => {});
    w.start();
    const emit = (event: unknown) => {
      const listener = emitInner as ((value: unknown) => void) | null;
      assert.ok(listener);
      listener(event);
    };

    emit({ type: "agent_end", messages: [] });
    await w.send({ type: "follow_up", message: "keep me" });
    emit({ type: "agent_settled" });
    await flushMicrotasks();
    assert.equal(attempts, 1);

    for (let i = 0; i < 3; i += 1) {
      mock.timers.tick(AgentSessionWrapper.maxQueuedDispatchRetryDelayMs);
      await flushMicrotasks();
    }

    assert.deepEqual(prompts, ["keep me"], "失败三次之后仍要继续重试，直到真的派发出去");
    await w.destroy();
  } finally {
    mock.timers.reset();
  }
});

test("agent_error reaches every listener even if an earlier listener throws", async () => {
  const events: unknown[] = [];
  const inner = makeStubInner({
    prompt: () => Promise.reject(new Error("boom")),
  });
  const w = new AgentSessionWrapper(inner);
  // First listener throws — must not prevent the second from receiving the event.
  w.onEvent(() => { throw new Error("listener broken"); });
  w.onEvent((e) => { events.push(e); });
  w.start();

  await w.send({ type: "prompt", message: "hi" });
  await flushMicrotasks();

  assert.equal(events.length, 1);
  assert.deepEqual(events[0], { type: "agent_error", errorMessage: "boom" });
});

test("non-Error prompt rejection is stringified in agent_error", async () => {
  const events: unknown[] = [];
  const inner = makeStubInner({
    prompt: () => Promise.reject("string error"), // not an Error instance
  });
  const w = new AgentSessionWrapper(inner);
  w.onEvent((e) => { events.push(e); });
  w.start();

  await w.send({ type: "prompt", message: "hi" });
  await flushMicrotasks();

  assert.equal(events.length, 1);
  assert.deepEqual(events[0], { type: "agent_error", errorMessage: "string error" });
});

test("agent event reaches every listener even if an earlier listener throws (M2)", async () => {
  const events: unknown[] = [];
  let capturedCb: ((event: unknown) => void) | undefined;
  const inner = makeStubInner({
    subscribe: (cb) => {
      capturedCb = cb as (event: unknown) => void;
      return () => {};
    },
  });
  const w = new AgentSessionWrapper(inner);
  // First listener throws — must not prevent the second from receiving the
  // event, and must not escape the subscribe callback into pi's loop.
  w.onEvent(() => {
    throw new Error("listener broken");
  });
  w.onEvent((e) => {
    events.push(e);
  });
  w.start();

  let thrown: unknown;
  try {
    capturedCb?.({ type: "custom_event" });
  } catch (err) {
    thrown = err;
  }

  assert.equal(thrown, undefined, "listener exception escaped the subscribe callback");
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], { type: "custom_event" });
});

test("set_agent_mode plan 不改工具装载（只读靠执行期拦截）", async () => {
  const applied: string[][] = [];
  const w = new AgentSessionWrapper(makeStubInner({
    setActiveToolsByName: (names) => { applied.push([...names]); },
  }));
  w.initPolicy("ask", "default");
  const result = await w.send({ type: "set_agent_mode", mode: "plan" }) as { agentMode: string };
  assert.equal(result.agentMode, "plan");
  // 切到 plan 若改了工具数组，整段前缀缓存就作废了 —— 只跟 preset 走。
  assert.deepEqual(applied.at(-1)?.slice().sort(), ["ask_user", "bash", "edit", "read", "write"]);
});

test("get_state includes agentMode", async () => {
  const w = new AgentSessionWrapper(makeStubInner());
  w.initPolicy("full", "full");
  const state = await w.send({ type: "get_state" }) as { agentMode: string; toolPreset: string };
  assert.equal(state.agentMode, "full");
  assert.equal(state.toolPreset, "full");
});

test("extension_ui_response resolves bridge confirm", async () => {
  const { ExtensionUiBridge } = await import("./extension-ui-bridge.ts");
  const w = new AgentSessionWrapper(makeStubInner());
  const events: unknown[] = [];
  const bridge = new ExtensionUiBridge((e) => { events.push(e); });
  w.attachUiBridge(bridge);
  const p = bridge.confirm("t", "m");
  const req = events[0] as { id: string };
  await w.send({ type: "extension_ui_response", id: req.id, confirmed: true });
  assert.equal(await p, true);
});
test("setAgentMode appends custom entry to sessionManager", () => {
  const customEntries: Array<{ customType: string; data: unknown }> = [];
  const stubSessionManager = {
    appendCustomEntry: (customType: string, data: unknown) => {
      customEntries.push({ customType, data });
      return "entry-id-1";
    },
  };
  const w = new AgentSessionWrapper(makeStubInner({ sessionManager: stubSessionManager }));
  w.setAgentMode("plan");

  assert.equal(w.agentMode, "plan");
  assert.equal(customEntries.length, 1);
  assert.equal(customEntries[0].customType, "desktop_agent_mode");
  assert.deepEqual(customEntries[0].data, { mode: "plan" });
});

test("send set_agent_mode appends custom entry to sessionManager", async () => {
  const customEntries: Array<{ customType: string; data: unknown }> = [];
  const stubSessionManager = {
    appendCustomEntry: (customType: string, data: unknown) => {
      customEntries.push({ customType, data });
      return "entry-id-2";
    },
  };
  const w = new AgentSessionWrapper(makeStubInner({ sessionManager: stubSessionManager }));
  await w.send({ type: "set_agent_mode", mode: "ask" });

  assert.equal(w.agentMode, "ask");
  assert.equal(customEntries.length, 1);
  assert.equal(customEntries[0].customType, "desktop_agent_mode");
  assert.deepEqual(customEntries[0].data, { mode: "ask" });
});

test("startRpcSession restores historical agentMode from session entries when not explicitly specified", async () => {
  const { SessionManager } = await import("./sdk-adapter.ts");
  const { mkdtempSync, rmSync } = await import("fs");
  const { tmpdir } = await import("os");
  const { join } = await import("path");

  const dir = mkdtempSync(join(tmpdir(), "pi-rpc-mode-test-"));
  try {
    const sm = SessionManager.create(dir, dir);
    sm.appendMessage({ role: "user", content: "hello" } as never);
    sm.appendCustomEntry("desktop_agent_mode", { mode: "plan" });
    (sm as unknown as { _rewriteFile?: () => void })._rewriteFile?.();

    const file = sm.getSessionFile()!;
    const id = sm.getSessionId();

    const { session, realSessionId } = await startRpcSession(id, file, dir);
    assert.equal(realSessionId, id);
    assert.equal(session.agentMode, "plan");
    await session.destroy();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// Task P2: concurrency / robustness fixes in the RPC session layer
// ============================================================================

// --- P2-1: prompt/fork/compact must be rejected while the inner session is
// streaming. The UI pre-disables these controls, but the server guard is the
// deterministic backstop against double-fired prompts, mid-stream forks (which
// copy a half-written .jsonl and then destroy() aborts the running loop), and
// mid-stream compacts (which read an in-flux branch).

/**
 * 发送通路只有一条：忙也走 prompt。
 *
 * 以前忙就 throw，前端于是自己另走一条 follow_up 通路 —— 两边状态一旦对不上，
 * 同一句话就会一会儿是转录气泡、一会儿是队列条。现在宿主自己排队，并把快照带回响应。
 */
test("send prompt while streaming is queued instead of rejected (single send path)", async () => {
  const prompts: string[] = [];
  const inner = makeStubInner({
    isStreaming: true,
    prompt: async (message) => {
      prompts.push(String(message));
    },
  });
  const w = new AgentSessionWrapper(inner);
  w.start();
  const result = (await w.send({
    type: "prompt",
    message: "hi",
    clientMessageId: "cmid-1",
  })) as {
    queued?: boolean;
    followUpQueue?: { items: Array<{ message: string }> };
  };
  assert.equal(result.queued, true);
  assert.deepEqual(
    result.followUpQueue?.items.map((item) => item.message),
    ["hi"],
  );
  // 还在跑：绝不能另开一轮。
  assert.deepEqual(prompts, []);
});

test("send fork is rejected while streaming (P2-1)", async () => {
  const inner = makeStubInner({ isStreaming: true });
  const w = new AgentSessionWrapper(inner);
  w.start();
  await assert.rejects(w.send({ type: "fork", entryId: "x" }), /Session is streaming/);
});

test("send compact is rejected while streaming (P2-1)", async () => {
  const inner = makeStubInner({ isStreaming: true });
  const w = new AgentSessionWrapper(inner);
  w.start();
  await assert.rejects(w.send({ type: "compact" }), /Session is streaming/);
});

// --- P2-4: the onDestroy → registry.delete(realSessionId) callback must not
// evict a NEWER wrapper that was registered under the same id while the old
// wrapper's destroy() was still in flight (its onDestroy runs only after
// awaiting abort/unsubscribe).

test("destroy of a replaced wrapper does not unregister the new wrapper (P2-4)", async () => {
  const { SessionManager } = await import("./sdk-adapter.ts");
  const { mkdtempSync, rmSync } = await import("fs");
  const { tmpdir } = await import("os");
  const { join } = await import("path");

  const dir = mkdtempSync(join(tmpdir(), "pi-rpc-owner-test-"));
  let id: string | undefined;
  try {
    const sm = SessionManager.create(dir, dir);
    sm.appendMessage({ role: "user", content: "hello" } as never);
    (sm as unknown as { _rewriteFile?: () => void })._rewriteFile?.();
    const file = sm.getSessionFile()!;
    id = sm.getSessionId();

    // Start a real wrapper — this registers it under `id` and installs the real
    // onDestroy → registry.delete(id) callback from lib/rpc-manager.ts.
    const first = await startRpcSession(id, file, dir);
    const registry = getRpcSessionRegistry();
    assert.equal(registry.get(id), first.session);

    // Simulate the race: while the old wrapper is being destroyed, a NEW
    // wrapper is registered under the same id.
    const replacement = new AgentSessionWrapper(makeStubInner());
    registry.set(id, replacement);

    // Fire the old wrapper's onDestroy callbacks.
    await first.session.destroy();

    // The old wrapper's registry.delete(id) must NOT remove the replacement.
    assert.equal(registry.get(id), replacement);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    // Best-effort cleanup so later tests don't observe a half-dead registry.
    if (id) getRpcSessionRegistry().delete(id);
  }
});

// --- P2-5: destroy() must unsubscribe BEFORE aborting. abort() emits terminal
// events (agent_end, agent_error, …) as it tears down the loop; with the SSE
// listener still attached those would be delivered to a stream that is about
// to close (previously papered over by the M2 try/catch per listener).
// Unsubscribing first shrinks the delivery window to ~zero.

test("destroy() unsubscribes before aborting to stop event delivery (P2-5)", async () => {
  const order: string[] = [];
  const inner = makeStubInner({
    abort: async () => { order.push("abort"); },
    subscribe: () => {
      return () => { order.push("unsubscribe"); };
    },
  });
  const w = new AgentSessionWrapper(inner);
  w.start();
  await w.destroy();
  assert.deepEqual(order, ["unsubscribe", "abort"]);
});


// ---------------------------------------------------------------------------
// 人工介入（HITL）：指令必须落到既有队列里，且不能丢
// ---------------------------------------------------------------------------

test("intervention steers the running loop with the exact skip instruction", async () => {
  const steered: string[] = [];
  const inner = makeStubInner({
    isStreaming: true,
    steer: async (msg: string) => { steered.push(msg); },
  });
  const w = new AgentSessionWrapper(inner);
  w.start();
  try {
    const outcome = await w.deliverIntervention(
      "[系统提示] 当前工具执行因无进展被系统强制跳过。请反思刚才为什么卡住，并立刻尝试其他替代方案继续完成任务。",
    );
    assert.equal(outcome.delivered, "steer");
    assert.deepEqual(steered, [
      "[系统提示] 当前工具执行因无进展被系统强制跳过。请反思刚才为什么卡住，并立刻尝试其他替代方案继续完成任务。",
    ]);
  } finally {
    await w.destroy();
  }
});

test("intervention opens a fresh turn when the session is idle", async () => {
  const prompted: string[] = [];
  const inner = makeStubInner({ prompt: async (msg: string) => { prompted.push(msg); } });
  const w = new AgentSessionWrapper(inner);
  w.start();
  try {
    const outcome = await w.deliverIntervention("你之前在 bash 之后似乎卡住了，请分析原因并给出新的执行方案。");
    assert.equal(outcome.delivered, "prompt");
    assert.equal(prompted.length, 1);
    assert.match(prompted[0]!, /你之前在 bash 之后似乎卡住了/);
  } finally {
    await w.destroy();
  }
});

/** 读私有队列（避免把内部字段暴露成公共 API）。 */
const queueOf = (w: AgentSessionWrapper) =>
  (w as unknown as { followUpQueue: { snapshot(): { items: Array<{ message: string }> } } }).followUpQueue;

test("intervention jumps ahead of already queued follow-ups", async () => {
  const prompted: string[] = [];
  let receive: (event: unknown) => void = () => {};
  const inner = makeStubInner({
    isStreaming: false,
    prompt: async (msg: string) => { prompted.push(msg); },
    subscribe: (cb) => { receive = cb; return () => {}; },
  });
  const w = new AgentSessionWrapper(inner);
  w.start();
  try {
    // agent_end 已到、settled 还没到 → 排队中的消息不会被立刻派发（真实存在的瞬态）。
    receive({ type: "agent_end", messages: [] });
    await w.send({ type: "follow_up", message: "用户排队的一条消息" });
    assert.equal(queueOf(w).snapshot().items.length, 1);

    const outcome = await w.deliverIntervention("[系统提示] 跳过当前工具");
    assert.equal(outcome.delivered, "queue");
    // 介入指令插到队首，优先级高于此前排队的用户消息。
    const items = queueOf(w).snapshot().items;
    assert.equal(items.length, 2);
    assert.equal(items[0]?.message, "[系统提示] 跳过当前工具");
    assert.equal(items[1]?.message, "用户排队的一条消息");
    assert.deepEqual(prompted, [], "这一轮还没 settled，不能抢跑");
  } finally {
    await w.destroy();
  }
});

test("a failing steer falls back to the queue instead of dropping the instruction", async () => {
  const errors: string[] = [];
  const inner = makeStubInner({
    isStreaming: true,
    steer: async () => { throw new Error("no active loop"); },
    prompt: async () => {},
  });
  const w = new AgentSessionWrapper(inner);
  w.start();
  w.onEvent((event) => {
    if (event.type === "agent_error") errors.push(String(event.errorMessage));
  });
  try {
    const outcome = await w.deliverIntervention("[系统提示] 跳过当前工具");
    assert.equal(outcome.delivered, "queue");
    const items = queueOf(w).snapshot().items;
    assert.equal(items[0]?.message, "[系统提示] 跳过当前工具");
    assert.ok(errors.some((text) => text.includes("no active loop")), "失败原因要报给 UI");
  } finally {
    await w.destroy();
  }
});

// 自定义 Provider 保存后只把会话标成「待重载」；模型下拉来自 /api/models 的独立
// runtime，所以新模型点得到、会话里却 getModel 不到 —— 表现为「点了没反应」。
// set_model 必须在查表前自己重载一次。
test("set_model reloads pending resources before resolving the model", async () => {
  const model = { id: "qwen3-vl-30b-a3b", provider: "qwen3-30b" };
  let reloads = 0;
  let registered = false;
  let switchedTo: unknown = null;
  const inner = makeStubInner() as unknown as Record<string, unknown>;
  inner.reload = async () => {
    reloads += 1;
    registered = true;
  };
  inner.modelRuntime = {
    getModel: (provider: string, modelId: string) =>
      registered && provider === model.provider && modelId === model.id ? model : undefined,
  };
  inner.setModel = async (picked: unknown) => {
    switchedTo = picked;
  };
  const w = new AgentSessionWrapper(inner as never);
  w.requestResourceReload();
  try {
    const result = await w.send({ type: "set_model", provider: model.provider, modelId: model.id });
    assert.equal(reloads, 1, "查表前必须先重载，否则新 Provider 永远查不到");
    assert.equal(switchedTo, model);
    assert.deepEqual(result, { id: model.id, provider: model.provider });
  } finally {
    await w.destroy();
  }
});

// ============================================================================
// 僵尸流自愈：pi 的 isStreaming 只在自己的 finally 里复位。模型连接静默断掉时
// 这一位会永久停在 true，之后每条 prompt 都被 backstop 拒收 —— 用户只能重启。
// ============================================================================

test("prompt recovers a stuck (silent) stream instead of rejecting forever", async () => {
  const originalSilence = AgentSessionWrapper.stuckSilenceMs;
  const originalWait = AgentSessionWrapper.stuckAbortWaitMs;
  AgentSessionWrapper.stuckSilenceMs = 0;
  AgentSessionWrapper.stuckAbortWaitMs = 200;
  try {
    let aborted = 0;
    const prompts: string[] = [];
    const inner = makeStubInner({ isStreaming: true, prompt: async (message) => { prompts.push(message); } }) as unknown as {
      isStreaming: boolean;
      abort: () => Promise<void>;
    };
    inner.abort = async () => {
      aborted += 1;
      inner.isStreaming = false;
    };
    const w = new AgentSessionWrapper(inner as never);
    w.start();
    try {
      await w.send({ type: "prompt", message: "hi" });
      await flushMicrotasks();
      assert.equal(aborted, 1, "僵尸流必须先被 abort，而不是把消息丢回去");
      assert.deepEqual(prompts, ["hi"], "恢复后这条消息要照常发出去");
    } finally {
      await w.destroy();
    }
  } finally {
    AgentSessionWrapper.stuckSilenceMs = originalSilence;
    AgentSessionWrapper.stuckAbortWaitMs = originalWait;
  }
});

test("abort that cannot clear the stream surfaces SESSION_STUCK, not SESSION_BUSY", async () => {
  const originalSilence = AgentSessionWrapper.stuckSilenceMs;
  const originalWait = AgentSessionWrapper.stuckAbortWaitMs;
  AgentSessionWrapper.stuckSilenceMs = 0;
  AgentSessionWrapper.stuckAbortWaitMs = 150;
  try {
    const inner = makeStubInner({ isStreaming: true });
    const w = new AgentSessionWrapper(inner);
    w.start();
    try {
      await assert.rejects(w.send({ type: "prompt", message: "hi" }), /SESSION_STUCK/);
    } finally {
      await w.destroy();
    }
  } finally {
    AgentSessionWrapper.stuckSilenceMs = originalSilence;
    AgentSessionWrapper.stuckAbortWaitMs = originalWait;
  }
});

test("a live stream (recent events) is still rejected, never aborted", async () => {
  let aborted = 0;
  const inner = makeStubInner({ isStreaming: true }) as unknown as {
    abort: () => Promise<void>;
  };
  inner.abort = async () => {
    aborted += 1;
  };
  const w = new AgentSessionWrapper(inner as never);
  w.start();
  try {
    // 判据没变（刚发出去的一轮不算僵尸），变的只是处理方式：拒收 → 排队。
    const result = (await w.send({ type: "prompt", message: "hi" })) as { queued?: boolean };
    assert.equal(result.queued, true, "活着的这一轮只能被排队，不能另开一轮");
    assert.equal(aborted, 0, "刚发出去的一轮不能被误杀");
  } finally {
    await w.destroy();
  }
});

test("收尾守卫：agent_end 之后既不打断会话，也不自己续一轮（没有 loop 计划时）", async () => {
  let receive: (event: unknown) => void = () => {};
  let aborted = 0;
  let prompted = 0;
  const inner = makeStubInner({
    isStreaming: true,
    subscribe: (cb) => { receive = cb; return () => {}; },
    prompt: async () => {
      prompted += 1;
      return {};
    },
  }) as unknown as { abort: () => Promise<void> };
  inner.abort = async () => {
    aborted += 1;
  };
  const w = new AgentSessionWrapper(inner as never);
  w.start();
  try {
    receive({ type: "agent_end", messages: [] });
    /* 守卫是 fire-and-forget：给它的 dynamic import 一点时间再判。 */
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(aborted, 0);
    assert.equal(prompted, 0, "没有未终结的活，不许自己续一轮");
  } finally {
    await w.destroy();
  }
});

test("a pending agent_end blocks recovery: that turn is settling, not stuck", async () => {
  let receive: (event: unknown) => void = () => {};
  let aborted = 0;
  const inner = makeStubInner({
    isStreaming: true,
    subscribe: (cb) => { receive = cb; return () => {}; },
  }) as unknown as { abort: () => Promise<void> };
  inner.abort = async () => {
    aborted += 1;
  };
  const originalSilence = AgentSessionWrapper.stuckSilenceMs;
  AgentSessionWrapper.stuckSilenceMs = 0;
  const w = new AgentSessionWrapper(inner as never);
  w.start();
  try {
    receive({ type: "agent_end", messages: [] });
    const result = (await w.send({ type: "prompt", message: "hi" })) as { queued?: boolean };
    assert.equal(result.queued, true, "正在收尾的一轮：这句话排队等 settled 后派发");
    assert.equal(aborted, 0);
  } finally {
    AgentSessionWrapper.stuckSilenceMs = originalSilence;
    await w.destroy();
  }
});

/**
 * settled 丢了的那一侧：agent_end 迟迟等不到 agent_settled。
 *
 * 这一条和上一条是一对。上一条保证「正常收尾别抢」；这一条保证「等不到就别等死」——
 * 两条自救路径（recoverStuckStream / startStuckWatchdog）都以 pendingAgentEnd 为
 * 正常收尾而让位，settled 真丢时它们会一起让位，会话永久判 streaming，之后每条
 * prompt 都被静默排进 follow_up 队列（面板上就是"发了没反应"）。
 */
test("a stale pending agent_end stops blocking recovery", async () => {
  let receive: (event: unknown) => void = () => {};
  let aborted = 0;
  const inner = makeStubInner({
    isStreaming: true,
    subscribe: (cb) => { receive = cb; return () => {}; },
  }) as unknown as { abort: () => Promise<void> };
  inner.abort = async () => {
    aborted += 1;
  };
  const originalSilence = AgentSessionWrapper.stuckSilenceMs;
  const originalLost = AgentSessionWrapper.settleLostMs;
  AgentSessionWrapper.stuckSilenceMs = 0;
  AgentSessionWrapper.settleLostMs = 0;
  const w = new AgentSessionWrapper(inner as never);
  w.start();
  try {
    receive({ type: "agent_end", messages: [] });
    /**
     * 不变量只有一条：过期的 pendingAgentEnd 不能再让它「让位」。
     * stub 的 isStreaming 恒为 true，所以 abort 之后必然等不到停止并抛 SESSION_STUCK ——
     * 那也是"救不了"，但和"根本不尝试"是两回事，正是这条用例要钉住的差别。
     */
    const outcome = await (w as unknown as { recoverStuckStream: () => Promise<boolean> })
      .recoverStuckStream()
      .then(() => "returned")
      .catch((error: Error) => error.message);
    assert.equal(aborted, 1, "过期 pendingAgentEnd 必须让它真去 abort，而不是继续让位");
    assert.match(String(outcome), /SESSION_STUCK|returned/);
  } finally {
    AgentSessionWrapper.stuckSilenceMs = originalSilence;
    AgentSessionWrapper.settleLostMs = originalLost;
    await w.destroy();
  }
});



// 界面按 clientMessageId 对账，才不会把同一条用户消息画成两个气泡。
// 这是「同一个对话重复发」的根因修复：id 由 Host 带回，与文本规范化/重载时机无关。
test("the user message echo carries the client message id", async () => {
  let receive: (event: unknown) => void = () => {};
  const inner = makeStubInner({ subscribe: (cb) => { receive = cb; return () => {}; } });
  const w = new AgentSessionWrapper(inner);
  const seen: Array<{ type?: string; id?: string }> = [];
  w.onEvent((event) => {
    const ev = event as { type?: string; message?: { clientMessageId?: string } };
    seen.push({ type: ev.type, id: ev.message?.clientMessageId });
  });
  w.start();
  try {
    await w.send({ type: "prompt", message: "这个是什么? 简答", clientMessageId: "client-echo-1" });
    receive({ type: "message_end", message: { role: "user", content: "这个是什么? 简答" } });
    assert.deepEqual(seen.at(-1), { type: "message_end", id: "client-echo-1" });
  } finally {
    await w.destroy();
  }
});

test("the echo id only attaches to the matching text and is consumed once", async () => {
  let receive: (event: unknown) => void = () => {};
  const inner = makeStubInner({ subscribe: (cb) => { receive = cb; return () => {}; } });
  const w = new AgentSessionWrapper(inner);
  const seen: Array<string | undefined> = [];
  w.onEvent((event) => {
    const ev = event as { type?: string; message?: { clientMessageId?: string } };
    if (ev.type === "message_end") seen.push(ev.message?.clientMessageId);
  });
  w.start();
  try {
    await w.send({ type: "prompt", message: "继续", clientMessageId: "client-A" });
    receive({ type: "message_end", message: { role: "user", content: "别的话" } });
    receive({ type: "message_end", message: { role: "user", content: "继续" } });
    receive({ type: "message_end", message: { role: "user", content: "继续" } });
    assert.deepEqual(seen, [undefined, "client-A", undefined]);
  } finally {
    await w.destroy();
  }
});


// 僵尸流看门狗：Host 不再等“下一条 prompt”才自愈（源码级断言，避免定时器测试抖动）。
test("后台看门狗：prompt 开轮时启动，判据排除在跑的工具且有恢复冷却", () => {
  assert.match(source, /this\.runStartedAt = Date\.now\(\);\s*this\.startStuckWatchdog\(\);/);
  assert.match(source, /if \(this\.runningToolCalls > 0\) return;/);
  assert.match(source, /stuckRecoveredAt < 60_000/);
  assert.match(source, /private stopStuckWatchdog\(\): void/);
  assert.match(source, /tool_execution_start"\) this\.runningToolCalls \+= 1/);
});
