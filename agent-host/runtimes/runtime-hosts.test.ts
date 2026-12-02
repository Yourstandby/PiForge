import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertRuntimeCapability, RuntimeCapabilityError } from "./agent-runtime.ts";
import { createPiRuntimeHost } from "./pi-runtime.ts";
import { createRpiRuntimeHost, readSessionIdFromState } from "./rpi-runtime.ts";
import { RpiClient } from "./rpi-client.ts";

/** 假 rpi：ready 帧自报能力，prompt 回一条 text_delta 事件 + 响应。 */
const FAKE_RPI = [
  'const readline = require("node:readline");',
  'const out = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");',
  "out({",
  '  type: "ready",',
  '  piCompatibilityTarget: "1.2.0",',
  '  supportedCommands: ["prompt", "abort", "get_state", "stop"],',
  '  supportedEvents: ["message_update"],',
  "});",
  'readline.createInterface({ input: process.stdin }).on("line", (line) => {',
  "  const frame = JSON.parse(line);",
  '  if (frame.type === "get_state") {',
  '    out({ type: "response", id: frame.id, command: "get_state", status: "ok", result: { sessionId: "sess-42" } });',
  "  }",
  '  if (frame.type === "prompt") {',
  '    out({ type: "message_update", eventType: "text_delta", delta: frame.message });',
  '    out({ type: "response", id: frame.id, command: "prompt", status: "ok", result: { ok: true } });',
  "  }",
  '  if (frame.type === "abort") out({ type: "response", id: frame.id, command: "abort", status: "ok" });',
  '  if (frame.type === "stop") process.exit(0);',
  "});",
].join("\n");

function withFakeRpi(run: (path: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "piforge-rpi-host-"));
  const path = join(dir, "fake-rpi.cjs");
  writeFileSync(path, FAKE_RPI, "utf8");
  return run(path).finally(() => rmSync(dir, { recursive: true, force: true }));
}

function hostFor(scriptPath: string) {
  return createRpiRuntimeHost({
    binaryPath: process.execPath,
    cwd: tmpdir(),
    readyTimeoutMs: 10_000,
    requestTimeoutMs: 10_000,
    // 用 node 跑脚本：把 args 换掉就等价于 rpi 本体。
    createClient: (options) => new RpiClient({ ...options, args: [scriptPath] }),
  });
}

test("rpi host: ready 自报能力，建会话拿到上游 id", async () => {
  await withFakeRpi(async (path) => {
    const host = hostFor(path);
    await host.start();
    assert.equal(host.piBaseline, "1.2.0");
    assert.deepEqual(host.handshake?.supportedCommands.includes("prompt"), true);

    const session = await host.createSession();
    assert.equal(session.runtimeId, "rpi");
    assert.equal(session.sessionId, "sess-42");
    assert.equal(session.sdk, null);
    for (const capability of ["prompt", "abort", "events"] as const) {
      assert.equal(session.capabilities.has(capability), true, capability);
    }
    await host.dispose();
  });
});

test("rpi host: sendPrompt 的事件流与响应都能对上", async () => {
  await withFakeRpi(async (path) => {
    const host = hostFor(path);
    await host.start();
    const session = await host.createSession({ sessionId: "explicit" });
    assert.equal(session.sessionId, "explicit");

    const seen: string[] = [];
    const off = session.onEvent((event) => {
      seen.push(String(event.type));
    });
    await session.sendPrompt("你好");
    assert.deepEqual(seen, ["message_update"]);
    off();
    await session.abort();
    await host.dispose();
  });
});

test("pi 底座：只暴露 sdk-session，窄接口明确拒绝而不是假装支持", async () => {
  const fakeSession = { sessionId: "pi-1" };
  const host = createPiRuntimeHost({ createSession: async () => ({ session: fakeSession }) });
  await host.start();
  const session = await host.createSession();
  assert.equal(session.runtimeId, "pi");
  assert.equal(session.sessionId, "pi-1");
  assert.equal(session.sdk, fakeSession);
  assert.deepEqual([...session.capabilities], ["sdk-session"]);

  await assert.rejects(session.sendPrompt("x"), (error: unknown) => {
    assert.ok(error instanceof RuntimeCapabilityError);
    assert.equal(error.capability, "prompt");
    assert.match(error.message, /AgentSessionWrapper/);
    return true;
  });
  assert.throws(() => session.onEvent(() => {}), RuntimeCapabilityError);
  assert.throws(() => assertRuntimeCapability(session, "prompt"), RuntimeCapabilityError);
  assert.doesNotThrow(() => assertRuntimeCapability(session, "sdk-session"));
});

test("pi 底座：fork 改名后以 realSessionId 为准", async () => {
  const host = createPiRuntimeHost({
    createSession: async () => ({ session: { sessionId: "old" }, realSessionId: "new" }),
  });
  const session = await host.createSession();
  assert.equal(session.sessionId, "new");
});

test("readSessionIdFromState: 认几种字段名，认不出返回 null", () => {
  assert.equal(readSessionIdFromState({ sessionId: "a" }), "a");
  assert.equal(readSessionIdFromState({ session_id: "b" }), "b");
  assert.equal(readSessionIdFromState({ id: "c" }), "c");
  assert.equal(readSessionIdFromState({ session: { id: "d" } }), "d");
  assert.equal(readSessionIdFromState({}), null);
  assert.equal(readSessionIdFromState(null), null);
  assert.equal(readSessionIdFromState("x"), null);
});
