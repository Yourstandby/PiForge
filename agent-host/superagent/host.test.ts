/**
 * 端到端（全假依赖）：Source 拉 → 门 → 研判 → 工单 → 派工 → 回报 → 回写一句话。
 * 这是"没 token 也能验证"的那条线。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSuperagentHost } from "./host.ts";
import type { GitHubEvent } from "./sources/github/read.ts";
import type { FetchLike } from "./sources/github/poll.ts";

const AT = "2026-01-01T00:00:00.000Z";

test("全链路：拉取 → 研判 accept → 工单 → 派工 → 回写确认", async () => {
  const dir = mkdtempSync(join(tmpdir(), "superagent-host-"));
  const events: GitHubEvent[] = [{
    kind: "issue", repo: "acme/app", number: 1, title: "登录偶发 500",
    body: "@pi-forge-bot 能修吗", user: { login: "alice" }, at: AT, url: "https://github.com/acme/app/issues/1",
  }];
  const spawned: { name: string; task: string; cwd: string }[] = [];
  const posted: string[] = [];
  const fetched: string[] = [];

  const host = createSuperagentHost({
    stateDir: dir,
    repo: "acme/app",
    agentLogins: ["pi-forge-bot"],
    allowed: ["alice"],
    acceptMode: "auto",
    enabledRules: ["bug"],
    intervalMs: 60_000,
    maintenanceIntervalMs: 0,
    client: { list: async () => ({ items: events, cursor: "c1" }) },
    complete: async () => JSON.stringify({ kind: "accept", title: "修登录 500", scope: "src/auth/", rules: ["bug"], acknowledgement: "收到，我看看" }),
    spawnSubagent: async (input) => { spawned.push(input); return { ok: true, text: "修好了" }; },
    fetch: (async (url: string, init?: { method?: string; body?: string }) => {
      fetched.push(`${init?.method ?? "GET"} ${url}`);
      return { status: 201, headers: { get: () => null }, json: async () => ({}) };
    }) as FetchLike,
  });

  await host.runtime.start();
  await host.runtime.passes.tick();   // 拉 Source → 进域 → 产生候选
  await host.assessor.idle();          // 研判
  await host.runtime.passes.tick();   // 派工（launch effect）+ 回写（reply effect）

  const tickets = host.runtime.store.tickets.list();
  assert.equal(tickets.length, 1, "应当开出一张工单");
  assert.equal(tickets[0]!.title, "修登录 500");
  assert.ok(spawned.length >= 1, "应当派给子 Agent");
  assert.match(spawned[0]!.name, /^worker-/);
  assert.ok(fetched.some((line) => line.startsWith("POST") && /comments/.test(line)), "应当把确认写到 GitHub");

  const health = host.runtime.health();
  assert.deepEqual(health.struggling, []);
  await host.runtime.stop();
  rmSync(dir, { recursive: true, force: true });
});

test("observe 模式：同样拉取与研判，但一张工单都不开、一句话都不说", async () => {
  const dir = mkdtempSync(join(tmpdir(), "superagent-observe-"));
  const spawned: unknown[] = [];
  const host = createSuperagentHost({
    stateDir: dir,
    repo: "acme/app",
    agentLogins: ["pi-forge-bot"],
    allowed: [],
    bots: ["ci-bot"],
    acceptMode: "observe",
    enabledRules: ["bug"],
    intervalMs: 60_000,
    maintenanceIntervalMs: 0,
    client: { list: async () => ({ items: [{ kind: "issue", repo: "acme/app", number: 2, title: "顺手改个标题", body: "@pi-forge-bot", user: { login: "ci-bot", type: "Bot" }, at: AT } as GitHubEvent], cursor: "c2" }) },
    complete: async () => JSON.stringify({ kind: "accept", title: "改标题", scope: "docs/", rules: ["bug"] }),
    spawnSubagent: async (input) => { spawned.push(input); return { ok: true, text: "done" }; },
    fetch: (async () => ({ status: 201, headers: { get: () => null }, json: async () => ({}) })) as unknown as FetchLike,
  });

  await host.runtime.start();
  await host.runtime.passes.tick();
  await host.assessor.idle();
  await host.runtime.passes.tick();

  assert.equal(host.runtime.store.tickets.list().length, 0, "observe 绝不接单");
  assert.deepEqual(spawned, [], "observe 绝不派工");
  const decisions = host.runtime.store.decisions.byThread("github:acme/app#2");
  assert.equal(decisions.length, 1);
  assert.match(JSON.stringify(decisions[0]), /wouldAccept/);
  await host.runtime.stop();
  rmSync(dir, { recursive: true, force: true });
});
