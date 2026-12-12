import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import type { SessionEntry } from "./types.ts";

/**
   * 先清掉 PI_PACKAGE_DIR 再加载 SDK。
   *
   * 从打包版 PiForge 里启动的 shell 会继承 `PI_PACKAGE_DIR=<resources>/standalone/node_modules/
   * @earendil-works/pi-coding-agent`（agent-host 入口 wrapper 设的）。SDK 在模块顶层读它决定
   * `getPackageDir()`，于是 `exportSessionToHtml` 会去解压包目录里的 export-html —— 在仓库里开发时
   * 那个目录可能根本不存在（或残留旧版本），测试就变成"看打包产物脸色"。
   *
   * 静态 import 会被提升到本文件 body 之前求值，所以这里必须动态 import。
   */
delete process.env.PI_PACKAGE_DIR;
const { SessionManager } = await import("@earendil-works/pi-coding-agent");
const { formatEntriesToMarkdown, exportSessionToHtml } = await import("./session-export.ts");

test("formatEntriesToMarkdown returns empty string for empty entries", () => {
  const result = formatEntriesToMarkdown([]);
  assert.equal(result, "");
});

test("formatEntriesToMarkdown formats user messages correctly", () => {
  const entries: SessionEntry[] = [
    {
      type: "message",
      id: "m1",
      parentId: null,
      timestamp: "2026-07-28T00:00:00Z",
      message: {
        role: "user",
        content: "Hello, pi!",
      },
    },
    {
      type: "message",
      id: "m2",
      parentId: "m1",
      timestamp: "2026-07-28T00:01:00Z",
      message: {
        role: "user",
        content: [
          { type: "text", text: "Line 1" },
          { type: "image", source: { type: "base64", data: "..." } },
          { type: "text", text: "Line 2" },
        ],
      },
    },
  ];

  const markdown = formatEntriesToMarkdown(entries);
  assert.ok(markdown.includes("## User"));
  assert.ok(markdown.includes("Hello, pi!"));
  assert.ok(markdown.includes("Line 1\n[Image]\nLine 2"));
});

test("formatEntriesToMarkdown formats assistant messages with text, thinking, and tool calls", () => {
  const entries: SessionEntry[] = [
    {
      type: "message",
      id: "m3",
      parentId: null,
      timestamp: "2026-07-28T00:02:00Z",
      message: {
        role: "assistant",
        model: "test-model",
        provider: "test-provider",
        content: [
          { type: "thinking", thinking: "Analyzing user input..." },
          { type: "text", text: "I will use bash tool." },
          {
            type: "toolCall",
            toolCallId: "tc-1",
            toolName: "bash",
            input: { command: "echo hello" },
          },
        ],
      },
    },
  ];

  const markdown = formatEntriesToMarkdown(entries);
  assert.ok(markdown.includes("## Assistant"));
  assert.ok(markdown.includes("> *Thinking:*\n> Analyzing user input..."));
  assert.ok(markdown.includes("I will use bash tool."));
  assert.ok(markdown.includes("### Tool Call: `bash`"));
  assert.ok(markdown.includes('"command": "echo hello"'));
});

test("formatEntriesToMarkdown formats tool results and errors", () => {
  const entries: SessionEntry[] = [
    {
      type: "message",
      id: "m4",
      parentId: "m3",
      timestamp: "2026-07-28T00:03:00Z",
      message: {
        role: "toolResult",
        toolCallId: "tc-1",
        toolName: "bash",
        content: [{ type: "text", text: "hello" }],
        isError: false,
      },
    },
    {
      type: "message",
      id: "m5",
      parentId: "m4",
      timestamp: "2026-07-28T00:04:00Z",
      message: {
        role: "toolResult",
        toolCallId: "tc-2",
        toolName: "read",
        content: [{ type: "text", text: "File not found" }],
        isError: true,
      },
    },
  ];

  const markdown = formatEntriesToMarkdown(entries);
  assert.ok(markdown.includes("### Tool Result: `bash`"));
  assert.ok(markdown.includes("```\nhello\n```"));
  assert.ok(markdown.includes("### Tool Result: `read` (Error)"));
  assert.ok(markdown.includes("File not found"));
});

test("formatEntriesToMarkdown formats compaction and custom entries", () => {
  const entries: SessionEntry[] = [
    {
      type: "compaction",
      id: "c1",
      parentId: null,
      timestamp: "2026-07-28T00:05:00Z",
      summary: "Compacted history",
      firstKeptEntryId: "m1",
      tokensBefore: 1000,
    },
  ];

  const markdown = formatEntriesToMarkdown(entries);
  assert.equal(markdown, "> *Session compacted: Compacted history*");
});

test("exportSessionToHtml throws ENOENT for non-existent file path", async () => {
  await assert.rejects(
    async () => {
      await exportSessionToHtml("non-existent-session-path.jsonl");
    },
    (err: Error) => {
      assert.ok(err.message.includes("non-existent-session-path.jsonl") || err.message.includes("ENOENT"));
      return true;
    }
  );
});

test("HTML export resolves the installed native Pi exporter for files and sessions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-export-native-"));
  try {
    const input = join(dir, "session.jsonl");
    const entries = [
      { type: "session", version: 3, id: "export-fixture", timestamp: new Date().toISOString(), cwd: dir },
      { type: "message", id: "message-fixture", parentId: null, timestamp: new Date().toISOString(), message: { role: "user", content: "export-fixture-message", timestamp: Date.now() } },
    ];
    writeFileSync(input, entries.map(entry => JSON.stringify(entry)).join("\n") + "\n");
    for (const source of [input, SessionManager.open(input)]) {
      const output = join(dir, typeof source === "string" ? "file.html" : "session.html");
      assert.equal(await exportSessionToHtml(source, { outputPath: output }), output);
      const html = readFileSync(output, "utf8");
      assert.match(html, /<!DOCTYPE html>/i);
      const embedded = html.match(/<script id="session-data" type="application\/json">([^<]+)<\/script>/);
      assert.ok(embedded, "native HTML must include session data");
      const data = JSON.parse(Buffer.from(embedded[1], "base64").toString("utf8"));
      assert.equal(data.entries[0].message.content, "export-fixture-message");
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
