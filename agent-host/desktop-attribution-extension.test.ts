/**
 * 归属摘要注入的两条硬约束，各钉一条：
 *   1. 没有别的会话共用 checkout 时，一个字都不许往 system prompt 里加
 *      （白白改变前缀 = 整段历史缓存作废）；
 *   2. 拿不到会话 id（会话还没建好）时安全退出，不抛。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { createDesktopAttributionExtension, resetAttributionLatchForTest } from "./desktop-attribution-extension.ts";
import type { ExtensionAPI } from "./sdk-adapter.ts";

function setup(): { handlers: Map<string, (event: unknown) => unknown>; run: (event: unknown) => Promise<void> } {
  const handlers = new Map<string, (event: unknown) => unknown>();
  const pi = {
    on: (name: string, handler: (event: unknown) => unknown) => handlers.set(name, handler),
    getAllTools: () => [],
  } as unknown as ExtensionAPI;
  createDesktopAttributionExtension({ sessionId: "sess-1" }, "/nonexistent-cwd")(pi);
  return {
    handlers,
    run: async (event) => {
      await handlers.get("before_agent_start")?.(event);
    },
  };
}

test("注册的是 before_agent_start，且没有并发会话时不动 appendSystemPrompt", async () => {
  const sessionsRoot = mkdtempSync(path.join(tmpdir(), "attr-ext-")) as string;
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = sessionsRoot;
  mkdirSync(path.join(sessionsRoot, "sessions"), { recursive: true });
  resetAttributionLatchForTest();
  try {
    const repo = mkdtempSync(path.join(tmpdir(), "attr-ext-repo-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: repo });
      const handlers = new Map<string, (event: unknown) => unknown>();
      const pi = { on: (name: string, handler: (event: unknown) => unknown) => handlers.set(name, handler) } as unknown as ExtensionAPI;
      createDesktopAttributionExtension({ sessionId: "sess-1" }, repo)(pi);
      const event = { type: "before_agent_start", systemPromptOptions: { appendSystemPrompt: "CUSTOM" } };
      await handlers.get("before_agent_start")?.(event);
      assert.equal(event.systemPromptOptions.appendSystemPrompt, "CUSTOM");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  } finally {
    resetAttributionLatchForTest();
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(sessionsRoot, { recursive: true, force: true });
  }
});

test("会话 id 还没回填时安全退出", async () => {
  const handlers = new Map<string, (event: unknown) => unknown>();
  const pi = { on: (name: string, handler: (event: unknown) => unknown) => handlers.set(name, handler) } as unknown as ExtensionAPI;
  createDesktopAttributionExtension({ sessionId: "" }, "/tmp")(pi);
  const event = { type: "before_agent_start", systemPromptOptions: { appendSystemPrompt: "" } };
  await handlers.get("before_agent_start")?.(event);
  assert.equal(event.systemPromptOptions.appendSystemPrompt, "");
});
