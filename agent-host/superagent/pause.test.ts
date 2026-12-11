/**
 * 暂停语义（docs/003「Pause processing」）：事件照记，活不干。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startSuperagent, stopSuperagent, superagentSetPaused } from "./service.ts";
import type { GitHubEvent } from "./sources/github/read.ts";

const AT = "2026-01-01T00:00:00.000Z";

test("暂停：照记 Trigger、不派工；恢复后派工", async () => {
  const dir = mkdtempSync(join(tmpdir(), "superagent-pause-"));
  const events: GitHubEvent[] = [{
    kind: "issue", repo: "acme/app", number: 7, title: "登录 500",
    body: "@pi-forge-bot", user: { login: "alice" }, at: AT,
  }];
  const spawned: string[] = [];
  const runtime = await startSuperagent(
    {
      stateDir: dir, repo: "acme/app", agentLogins: ["pi-forge-bot"], allowed: ["alice"], bots: [],
      enabledRules: ["bug"], acceptMode: "auto", intervalMs: 60_000,
      client: { list: async () => ({ items: events, cursor: "c1" }) },
    },
    {
      complete: async () => JSON.stringify({ kind: "accept", title: "修登录 500", scope: "src/", rules: ["bug"] }),
      spawnSubagent: async (input) => { spawned.push(input.name); return { ok: true, text: "好了" }; },
    },
  );

  runtime.setPaused(true);
  assert.equal(runtime.isPaused(), true);
  assert.equal(superagentSetPaused(true).enabled, true);
  await runtime.passes.tick();          // 拉取仍发生
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(runtime.store.triggers.get("github:acme/app:issue:7:" + AT)?.id !== undefined, true, "暂停期间事件必须照记");
  assert.equal(spawned.length, 0, "暂停期间不许派工");
  assert.equal(runtime.store.tickets.list().length, 0, "暂停期间不推进 Eval");

  runtime.setPaused(false);
  await runtime.passes.tick();
  await new Promise((resolve) => setTimeout(resolve, 20));
  await runtime.passes.tick();
  assert.ok(spawned.length >= 1, "恢复后应当派工");
  await stopSuperagent();
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test("未启用时：暂停返回 { enabled: false }，不假装成功", () => {
  assert.deepEqual(superagentSetPaused(true), { enabled: false });
});
