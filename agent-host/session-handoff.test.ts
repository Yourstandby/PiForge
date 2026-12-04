import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHandoff, readHandoffRecord, readHandoffSource } from "./session-handoff.ts";

function at<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) throw new Error("索引越界：" + index);
  return item;
}

function parseJsonl(text: string): Record<string, unknown>[] {
  return text
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function v3File(dir: string): string {
  const path = join(dir, "2026-01-01T00-00-00-000Z_old.jsonl");
  writeFileSync(
    path,
    [
      JSON.stringify({ type: "session", version: 3, id: "old", timestamp: "2026-01-01T00:00:00.000Z", cwd: "D:/p" }),
      JSON.stringify({ type: "message", id: "m1", parentId: null, message: { role: "user", content: "第一问" } }),
      JSON.stringify({
        type: "message",
        id: "m2",
        parentId: "m1",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "先看文件" },
            { type: "toolCall", name: "read" },
          ],
        },
      }),
      JSON.stringify({ type: "message", id: "m3", parentId: "m2", message: { role: "user", content: "第二问" } }),
    ].join("\n"),
    "utf8",
  );
  return path;
}

function v4File(dir: string): string {
  const path = join(dir, "2026-01-01T00-00-00-000Z_rpi-old.jsonl");
  writeFileSync(
    path,
    [
      JSON.stringify({ kind: "header", version: 4, id: "rpi-old", createdAt: 1767225600000, cwd: "D:/p" }),
      JSON.stringify({ kind: "record", type: "operation_started", id: "r1" }),
      JSON.stringify({ kind: "entry", type: "message", id: "e1", message: { kind: "user", role: "user", content: "v4 提问" } }),
      JSON.stringify({
        kind: "entry",
        type: "message",
        id: "e2",
        message: { kind: "assistant", role: "assistant", content: [{ type: "text", text: "v4 回答" }] },
      }),
    ].join("\n"),
    "utf8",
  );
  return path;
}

test("readHandoffSource: v3 与 v4 都归一成同一组轮次", () => {
  const dir = mkdtempSync(join(tmpdir(), "piforge-handoff-"));
  try {
    const v3 = readHandoffSource(v3File(dir));
    assert.deepEqual(
      v3.map((turn) => [turn.role, turn.text]),
      [
        ["user", "第一问"],
        ["assistant", "先看文件"],
        ["user", "第二问"],
      ],
    );
    assert.deepEqual(at(v3, 1).tools, ["read"]);

    const v4 = readHandoffSource(v4File(dir));
    assert.deepEqual(
      v4.map((turn) => [turn.role, turn.text]),
      [
        ["user", "v4 提问"],
        ["assistant", "v4 回答"],
      ],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("createHandoff: 目标 rpi 写 handoffs/，记录可审计，源文件不动", () => {
  const root = mkdtempSync(join(tmpdir(), "piforge-handoff-"));
  try {
    const agentDir = join(root, "agent");
    mkdirSync(join(agentDir, "handoffs"), { recursive: true });
    const source = v3File(root);
    const before = readFileSync(source, "utf8");
    const result = createHandoff({
      sourcePath: source,
      sourceSessionId: "old",
      cwd: "D:/p",
      targetRuntime: "rpi",
      agentDir,
      now: new Date("2026-02-03T04:05:06.000Z"),
    });
    assert.match(result.sessionId, /^rpi-/);
    assert.equal(result.turns, 3);
    assert.equal(result.runtime, "rpi");
    assert.equal(result.path.startsWith(join(agentDir, "handoffs")), true);
    const written = parseJsonl(readFileSync(result.path, "utf8"));
    const header = at(written, 0);
    assert.equal(header.type, "session");
    assert.equal(header.id, result.sessionId);
    const record = JSON.parse(readFileSync(result.recordPath, "utf8")) as Record<string, unknown>;
    assert.equal(record.fromSessionId, "old");
    assert.equal(record.toRuntime, "rpi");
    assert.equal(record.turns, 3);
    assert.equal(readFileSync(source, "utf8"), before); // 源文件只读
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("createHandoff: 目标 pi 写进 sessions/<slug>/，侧栏据此能列出", () => {
  const root = mkdtempSync(join(tmpdir(), "piforge-handoff-"));
  try {
    const agentDir = join(root, "agent");
    const result = createHandoff({
      sourcePath: v4File(root),
      cwd: "D:/proj",
      targetRuntime: "pi",
      agentDir,
    });
    assert.equal(result.path.includes(join("sessions", "--D--proj--")), true);
    assert.match(result.sessionId, /^[0-9a-f-]{36}$/);
    const header = at(parseJsonl(readFileSync(result.path, "utf8")), 0);
    assert.equal(header.cwd, "D:/proj");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("readHandoffRecord: 转交来的会话读得到记录，普通会话返回 null", () => {
  const root = mkdtempSync(join(tmpdir(), "piforge-handoff-"));
  try {
    const agentDir = join(root, "agent");
    const result = createHandoff({
      sourcePath: v3File(root),
      sourceSessionId: "old",
      cwd: "D:/p",
      targetRuntime: "rpi",
      agentDir,
    });
    const record = readHandoffRecord(agentDir, result.sessionId);
    assert.ok(record);
    assert.equal(record.toSessionId, result.sessionId);
    assert.equal(record.fromSessionId, "old");
    assert.equal(record.turns, 3);

    assert.equal(readHandoffRecord(agentDir, "nope"), null);
    assert.equal(readHandoffRecord(agentDir, ""), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("readHandoffRecord: 记录损坏时返回 null，不抛错", () => {
  const root = mkdtempSync(join(tmpdir(), "piforge-handoff-"));
  try {
    const agentDir = join(root, "agent");
    const dir = join(agentDir, "handoffs");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "rpi-bad.record.json"), "{ 半截", "utf8");
    assert.equal(readHandoffRecord(agentDir, "rpi-bad"), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("createHandoff: 空会话直接报错，不产出空文件", () => {
  const root = mkdtempSync(join(tmpdir(), "piforge-handoff-"));
  try {
    const source = join(root, "empty.jsonl");
    writeFileSync(source, JSON.stringify({ type: "session", version: 3, id: "e", cwd: "D:/p" }) + "\n");
    assert.throws(
      () => createHandoff({ sourcePath: source, cwd: "D:/p", targetRuntime: "rpi", agentDir: join(root, "agent") }),
      /没有可转交的消息/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
