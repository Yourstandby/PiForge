import test from "node:test";
import assert from "node:assert/strict";
import {
  buildRpiModeArgs,
  describeRpiError,
  isRpiReadyFrame,
  isRpiResponseFrame,
  parseRpiFrame,
  RPI_PI_BASELINE,
} from "./rpi-protocol.ts";

test("buildRpiModeArgs: 一律 snapshot 模式，会话目录可指定", () => {
  assert.deepEqual(buildRpiModeArgs(), ["--rpc-message-updates", "snapshot", "--mode", "rpc"]);
  assert.deepEqual(buildRpiModeArgs({ sessionDir: "D:/home/rpi-sessions" }), [
    "--rpc-message-updates",
    "snapshot",
    "--mode",
    "rpc",
    "--session-dir",
    "D:/home/rpi-sessions",
  ]);
  // null = 用 rpi 自己的默认（会落进 <cwd>/.rpi/sessions），调用方应显式给。
  assert.equal(buildRpiModeArgs({ sessionDir: null }).includes("--session-dir"), false);
});

test("parseRpiFrame: ready 帧带 semantics", () => {
  const frame = parseRpiFrame('{"type":"ready","semantics":{"messageUpdates":"compact-deltas"}}');
  assert.ok(frame);
  assert.ok(isRpiReadyFrame(frame));
  assert.deepEqual(frame.semantics, { messageUpdates: "compact-deltas" });
});

test("parseRpiFrame: ok 响应保留 id 与 result", () => {
  const frame = parseRpiFrame('{"type":"response","id":7,"status":"ok","result":{"ok":1}}');
  assert.ok(frame && isRpiResponseFrame(frame));
  assert.equal(frame.id, 7);
  assert.equal(frame.status, "ok");
  assert.deepEqual(frame.result, { ok: 1 });
});

test("parseRpiFrame: 字符串 id 原样保留，错误响应带 error", () => {
  const frame = parseRpiFrame('{"type":"response","id":"a1","status":"error","error":{"message":"boom"}}');
  assert.ok(frame && isRpiResponseFrame(frame));
  assert.equal(frame.id, "a1");
  assert.equal(frame.status, "error");
  assert.equal(describeRpiError(frame.error), "boom");
});

test("parseRpiFrame: 缺 id 的响应归一成 null", () => {
  const frame = parseRpiFrame('{"type":"response","status":"ok"}');
  assert.ok(frame && isRpiResponseFrame(frame));
  assert.equal(frame.id, null);
});

test("parseRpiFrame: 事件帧原样透传", () => {
  const frame = parseRpiFrame('{"type":"message_update","delta":"你好"}');
  assert.ok(frame);
  assert.equal(frame.type, "message_update");
  assert.equal(frame.delta, "你好");
});

test("parseRpiFrame: 杂音返回 null 而不是抛错", () => {
  for (const line of ["", "   ", "not json", "[]", '"text"', "{}", '{"no":"type"}']) {
    assert.equal(parseRpiFrame(line), null, line);
  }
});

test("parseRpiFrame: 超长帧丢弃", () => {
  const line = JSON.stringify({ type: "message_update", delta: "x".repeat(64) });
  assert.equal(parseRpiFrame(line, 32), null);
  assert.ok(parseRpiFrame(line) !== null);
});

test("describeRpiError: 各种形状都能压成一句", () => {
  assert.equal(describeRpiError("plain"), "plain");
  assert.equal(describeRpiError({ message: "m" }), "m");
  assert.equal(describeRpiError({ detail: "d" }), "d");
  assert.equal(describeRpiError({ other: 1 }), '{"other":1}');
  assert.equal(describeRpiError(null), "未知错误");
  assert.equal(describeRpiError(42), "42");
});

test("PI 基线是协议自报的版本", () => {
  assert.match(RPI_PI_BASELINE, /^\d+\.\d+\.\d+$/);
});
