import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSessionContext, getSessionEntriesTailAsync } from "./session-reader.ts";
import type { SessionEntry } from "./types.ts";

test("context edits retain provenance for Fork and omit removed contributions", () => {
  const entries: SessionEntry[] = [
    { type: "message", id: "first", parentId: null, timestamp: "2026-09-30", message: { role: "user", content: "first" } },
    { type: "message", id: "second", parentId: "first", timestamp: "2026-09-30", message: { role: "user", content: "second" } },
    { type: "context_edit", id: "omit", parentId: "second", timestamp: "2026-09-30", targetId: "first", replacement: null },
    { type: "context_edit", id: "replace", parentId: "omit", timestamp: "2026-09-30", targetId: "second", replacement: { content: "replacement" } },
  ];
  const result = buildSessionContext(entries);
  assert.deepEqual(result.messages.map((message) => message.content), ["replacement"]);
  assert.deepEqual(result.entryIds, ["second"]);
  assert.deepEqual(buildSessionContext(entries, "second").entryIds, ["first", "second"]);
  assert.deepEqual(buildSessionContext(entries, null).messages, []);
});

test("compaction no longer hides the history before it (display projection)", () => {
  const entries: SessionEntry[] = [
    { type: "message", id: "u1", parentId: null, timestamp: "2026-09-30", message: { role: "user", content: "first question" } },
    { type: "message", id: "a1", parentId: "u1", timestamp: "2026-09-30", message: { role: "assistant", content: [{ type: "text", text: "first answer" }], model: "m", provider: "p" } },
    { type: "message", id: "u2", parentId: "a1", timestamp: "2026-09-30", message: { role: "user", content: "second question" } },
    { type: "compaction", id: "c1", parentId: "u2", timestamp: "2026-09-30", summary: "summary of above", firstKeptEntryId: "u3", tokensBefore: 1234 },
    { type: "message", id: "u3", parentId: "c1", timestamp: "2026-09-30", message: { role: "user", content: "third question" } },
  ];
  const result = buildSessionContext(entries, "u3");
  // 压缩点之前的提问依然在，压缩点自身只占一条 custom 标记（不进导航的提问刻度）
  assert.deepEqual(
    result.messages.map((message) => message.role),
    ["user", "assistant", "user", "custom", "user"],
  );
  assert.deepEqual(result.entryIds, ["u1", "a1", "u2", "c1", "u3"]);
  assert.deepEqual(
    result.messages.filter((message) => message.role === "user").map((message) => message.content),
    ["first question", "second question", "third question"],
  );
  const marker = result.messages[3] as { display?: boolean; content?: unknown };
  assert.equal(marker.display, true);
  assert.match(JSON.stringify(marker.content), /summary of above/);
});

test("尾巴读取：maxEntries 只留最后 N 条并标记 truncated", async () => {
  const dir = mkdtempSync(join(tmpdir(), "piforge-tail-"));
  try {
    const file = join(dir, "s.jsonl");
    const lines = [JSON.stringify({ type: "session", id: "s", timestamp: "2026-01-01T00:00:00.000Z" })];
    for (let i = 0; i < 5; i += 1) {
      lines.push(JSON.stringify({ type: "message", id: "m" + i, parentId: i ? "m" + (i - 1) : null, timestamp: "2026-01-01", message: { role: "user", content: "row " + i } }));
    }
    writeFileSync(file, lines.join("\n") + "\n", "utf8");
    const page = await getSessionEntriesTailAsync(file, { maxEntries: 3 });
    assert.deepEqual(page.entries.map((entry) => entry.id), ["m2", "m3", "m4"]);
    assert.equal(page.truncated, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("尾巴读取：按字节回读时从完整行开始，半个 JSON 不会成为条目", async () => {
  const dir = mkdtempSync(join(tmpdir(), "piforge-tail-"));
  try {
    const file = join(dir, "s.jsonl");
    const lines = [JSON.stringify({ type: "session", id: "s", timestamp: "2026-01-01T00:00:00.000Z" })];
    for (let i = 0; i < 800; i += 1) {
      lines.push(JSON.stringify({ type: "message", id: "m" + i, parentId: i ? "m" + (i - 1) : null, timestamp: "2026-01-01", message: { role: "user", content: "row " + i + " " + "x".repeat(20) } }));
    }
    writeFileSync(file, lines.join("\n") + "\n", "utf8");
    const page = await getSessionEntriesTailAsync(file, { maxBytes: 64_000, maxEntries: 100 });
    assert.equal(page.truncated, true);
    assert.ok(page.entries.length > 0);
    // 每一行都必须是完整条目（id 形如 m<数字>），不能出现半截。
    for (const entry of page.entries) assert.match(String(entry.id), /^m[0-9]+$/);
    assert.equal(page.entries[page.entries.length - 1]!.id, "m799");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("尾巴读取：alignToUser 把窗口拉回最近一条 user 消息，整屏不会只剩半轮", async () => {
  const dir = mkdtempSync(join(tmpdir(), "piforge-tail-"));
  try {
    const file = join(dir, "s.jsonl");
    const lines = [JSON.stringify({ type: "session", id: "s", timestamp: "2026-01-01T00:00:00.000Z" })];
    lines.push(JSON.stringify({ type: "message", id: "u0", parentId: null, timestamp: "2026-01-01", message: { role: "user", content: "ask" } }));
    for (let i = 0; i < 20; i += 1) {
      lines.push(JSON.stringify({ type: "message", id: "a" + i, parentId: i ? "a" + (i - 1) : "u0", timestamp: "2026-01-01", message: { role: i % 2 ? "toolResult" : "assistant", content: "row " + i } }));
    }
    writeFileSync(file, lines.join("\n") + "\n", "utf8");
    const plain = await getSessionEntriesTailAsync(file, { maxEntries: 3 });
    assert.equal(plain.entries.some((entry) => (entry as { message?: { role?: string } }).message?.role === "user"), false);
    const aligned = await getSessionEntriesTailAsync(file, { maxEntries: 3, alignToUser: true });
    assert.equal(aligned.entries[0]!.id, "u0");
    assert.equal(aligned.entries[aligned.entries.length - 1]!.id, "a19");
    // 会话头在 u0 之前，没进窗口 → 仍标记 truncated（与按 maxEntries 截断口径一致）
    assert.equal(aligned.truncated, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("尾巴读取：alignToUser 在默认字节窗口外时会扩大回读直到找到 user", async () => {
  const dir = mkdtempSync(join(tmpdir(), "piforge-tail-"));
  try {
    const file = join(dir, "s.jsonl");
    const lines = [JSON.stringify({ type: "session", id: "s", timestamp: "2026-01-01T00:00:00.000Z" })];
    lines.push(JSON.stringify({ type: "message", id: "u0", parentId: null, timestamp: "2026-01-01", message: { role: "user", content: "ask" } }));
    for (let i = 0; i < 400; i += 1) {
      lines.push(JSON.stringify({ type: "message", id: "a" + i, parentId: i ? "a" + (i - 1) : "u0", timestamp: "2026-01-01", message: { role: "assistant", content: "row " + i + " " + "x".repeat(200) } }));
    }
    writeFileSync(file, lines.join("\n") + "\n", "utf8");
    // 默认 2MB 字节窗口放得下全部；强行给 64KB 窗口验证扩窗逻辑
    const aligned = await getSessionEntriesTailAsync(file, { maxEntries: 10, maxBytes: 64_000, alignToUser: true });
    assert.equal(aligned.entries[0]!.id, "u0");
    assert.equal(aligned.entries[aligned.entries.length - 1]!.id, "a399");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("尾巴读取：文件比窗口小的时候返回全量且 truncated=false", async () => {
  const dir = mkdtempSync(join(tmpdir(), "piforge-tail-"));
  try {
    const file = join(dir, "s.jsonl");
    const lines = [
      JSON.stringify({ type: "session", id: "s", timestamp: "2026-01-01T00:00:00.000Z" }),
      JSON.stringify({ type: "message", id: "m0", parentId: null, timestamp: "2026-01-01", message: { role: "user", content: "hi" } }),
    ];
    writeFileSync(file, lines.join("\n") + "\n", "utf8");
    const page = await getSessionEntriesTailAsync(file, { maxEntries: 50 });
    assert.equal(page.truncated, false);
    assert.deepEqual(page.entries.map((entry) => entry.id), ["s", "m0"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
