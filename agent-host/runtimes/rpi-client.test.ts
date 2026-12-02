import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RpiClient, RpiClientError } from "./rpi-client.ts";

/** 假 rpi：按上游 protocol.rs 的帧形状回话，验桥而不是验上游。 */
const FAKE_RPI = [
  'const readline = require("node:readline");',
  'const out = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");',
  'out({ type: "ready", semantics: { messageUpdates: "compact-deltas" } });',
  'readline.createInterface({ input: process.stdin }).on("line", (line) => {',
  "  const frame = JSON.parse(line);",
  '  if (frame.type === "ping") out({ type: "response", id: frame.id, status: "ok", result: { pong: true } });',
  '  if (frame.type === "prompt") {',
  '    out({ type: "message_update", delta: "hi" });',
  '    out({ type: "response", id: frame.id, status: "ok", result: { ok: 1 } });',
  "  }",
  '  if (frame.type === "boom") out({ type: "response", id: frame.id, status: "error", error: { message: "nope" } });',
  '  if (frame.type === "stop") process.exit(0);',
  "});",
].join("\n");

/** 假 rpi：还没 ready 就退出，验启动失败的传播。 */
const DYING_RPI = [
  'process.stderr.write("fatal: provider missing\\n");',
  "process.exit(3);",
].join("\n");

function withScript(
  script: string,
  run: (path: string) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "piforge-rpi-"));
  const path = join(dir, "fake-rpi.cjs");
  writeFileSync(path, script, "utf8");
  return run(path).finally(() => rmSync(dir, { recursive: true, force: true }));
}

function clientFor(scriptPath: string): RpiClient {
  return new RpiClient({
    command: process.execPath,
    args: [scriptPath],
    cwd: tmpdir(),
    readyTimeoutMs: 10_000,
    requestTimeoutMs: 10_000,
  });
}

test("start 等到 ready 帧，request 按 id 对上响应", async () => {
  await withScript(FAKE_RPI, async (path) => {
    const client = clientFor(path);
    await client.start();
    assert.equal(client.running, true);
    assert.deepEqual(await client.request("ping"), { pong: true });
    await client.stop();
    assert.equal(client.running, false);
  });
});

test("事件帧送给订阅者，且退订后不再收到", async () => {
  await withScript(FAKE_RPI, async (path) => {
    const client = clientFor(path);
    await client.start();
    const seen: string[] = [];
    const off = client.onEvent((frame) => seen.push(frame.type));
    await client.request("prompt");
    assert.deepEqual(seen, ["message_update"]);
    off();
    await client.request("prompt");
    assert.deepEqual(seen, ["message_update"]);
    await client.stop();
  });
});

test("error 响应 reject 并带上上游原因", async () => {
  await withScript(FAKE_RPI, async (path) => {
    const client = clientFor(path);
    await client.start();
    await assert.rejects(client.request("boom"), (error: unknown) => {
      assert.ok(error instanceof RpiClientError);
      assert.match(error.message, /nope/);
      return true;
    });
    await client.stop();
  });
});

test("进程在 ready 前退出：start 失败并带上 stderr 尾部", async () => {
  await withScript(DYING_RPI, async (path) => {
    const client = clientFor(path);
    await assert.rejects(client.start(), (error: unknown) => {
      assert.ok(error instanceof RpiClientError);
      assert.match(error.message, /code=3/);
      assert.match(error.message, /provider missing/);
      return true;
    });
  });
});

test("未启动就发命令：立即 reject，不挂到超时", async () => {
  const client = new RpiClient({ command: process.execPath, args: ["-e", ""], cwd: tmpdir() });
  await assert.rejects(client.request("ping"), /尚未启动/);
});

test("命令超时 reject，不留下悬挂的 pending", async () => {
  await withScript(FAKE_RPI, async (path) => {
    const client = clientFor(path);
    await client.start();
    // 上游不认识 unknown_cmd，永远不会回响应。
    await assert.rejects(client.request("unknown_cmd", {}, 150), /超时/);
    await client.stop();
  });
});
