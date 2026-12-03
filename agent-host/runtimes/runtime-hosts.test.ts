import test from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertRuntimeCapability, RuntimeCapabilityError } from "./agent-runtime.ts";
import { createPiRuntimeHost } from "./pi-runtime.ts";
import { createDirectRpiRuntimeHost, readSessionIdFromState } from "./rpi-runtime.ts";
import { RpiBridgeClient } from "./rpi-bridge-client.ts";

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
  // 用 node 跑脚本：把 args 换掉就等价于 rpi 本体。
  return createDirectRpiRuntimeHost({
    binaryPath: process.execPath,
    args: [scriptPath],
    cwd: tmpdir(),
    readyTimeoutMs: 10_000,
    requestTimeoutMs: 10_000,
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

/** 假 rust-bridge：按 README 的协议说话，验 TS 侧解析而不是验边件。 */
const FAKE_BRIDGE = [
  'const readline = require("node:readline");',
  'const out = (frame) => process.stdout.write(JSON.stringify(frame) + String.fromCharCode(10));',
  'out({ type: "ready", handshake: { type: "ready", piCompatibilityTarget: "1.2.0", supportedCommands: ["prompt"], supportedEvents: ["message_update"] } });',
  'readline.createInterface({ input: process.stdin }).on("line", (line) => {',
  "  const frame = JSON.parse(line);",
  '  if (frame.op === "send") {',
  '    out({ type: "event", frame: { type: "message_update", eventType: "text_delta", delta: frame.message } });',
  '    out({ type: "response", id: frame.id, ok: true, result: { ok: true } });',
  "  }",
  '  if (frame.op === "abort") out({ type: "response", id: frame.id, ok: true });',
  '  if (frame.op === "state") out({ type: "response", id: frame.id, ok: true, result: { sessionId: "bridge-1" } });',
  '  if (frame.op === "boom") out({ type: "response", id: frame.id, ok: false, error: { message: "nope" } });',
  '  if (frame.op === "stop") process.exit(0);',
  "});",
].join("\n");

function withFakeBridge(run: (path: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "piforge-bridge-"));
  const path = join(dir, "fake-bridge.cjs");
  writeFileSync(path, FAKE_BRIDGE, "utf8");
  return run(path).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test("bridge 客户端：ready 握手、事件透传、错误响应都按协议落地", async () => {
  await withFakeBridge(async (path) => {
    const client = new RpiBridgeClient({
      bridgePath: process.execPath,
      rpiPath: "unused",
      cwd: tmpdir(),
      readyTimeoutMs: 10_000,
      requestTimeoutMs: 10_000,
      // 真边件是单个可执行文件；测试用 node 跑脚本，所以把参数换掉。
      spawnImpl: (command, _args, options) =>
        spawn(command, [path], options) as unknown as ChildProcessWithoutNullStreams,
    });

    await client.start();
    assert.equal(client.handshake?.piBaseline, "1.2.0");
    assert.deepEqual(client.handshake?.supportedCommands, ["prompt"]);

    const seen: string[] = [];
    const off = client.onEvent((frame) => seen.push(String(frame.type)));
    await client.request("send", { message: "你好" });
    assert.deepEqual(seen, ["message_update"]);
    off();

    assert.deepEqual(await client.request("state"), { sessionId: "bridge-1" });
    await assert.rejects(client.request("boom"), /nope/);
    await client.stop();
  });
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
