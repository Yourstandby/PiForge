/**
 * 服务层：默认关闭、缺提供者不启动、开了就跑、关了就停。
 * 用假 client / 假 complete / 假 spawn，不碰网络与模型。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  registerSuperagentProviders,
  startSuperagent,
  startSuperagentFromEnv,
  stopSuperagent,
  superagentConfigFromEnv,
  superagentOverview,
} from "./service.ts";
import type { GitHubEvent } from "./sources/github/read.ts";

const AT = "2026-01-01T00:00:00.000Z";

test("没开 PIFORGE_SUPERAGENT 就什么都不读", () => {
  assert.equal(superagentConfigFromEnv({}), undefined);
  assert.equal(superagentConfigFromEnv({ PIFORGE_SUPERAGENT: "1" }), undefined, "缺 repo 也当成没开");
  const config = superagentConfigFromEnv({
    PIFORGE_SUPERAGENT: "1", PIFORGE_SUPERAGENT_REPO: "acme/app", PIFORGE_SUPERAGENT_ALLOWED: "alice, bob",
    PIFORGE_SUPERAGENT_MODE: "auto", PIFORGE_SUPERAGENT_AGENT_LOGINS: "pi-forge-bot",
  }, "/state");
  assert.deepEqual(config, {
    stateDir: join("/state", "superagent"), repo: "acme/app", agentLogins: ["pi-forge-bot"],
    allowed: ["alice", "bob"], bots: [], enabledRules: [], acceptMode: "auto",
  });
});

test("没显式注册：自动接线后启动；没开环境变量时连日志都没有", async () => {
  const dir = mkdtempSync(join(tmpdir(), "superagent-service-"));
  const lines: string[] = [];
  const runtime = await startSuperagentFromEnv((line) => lines.push(line), dir);
  assert.equal(runtime, undefined);
  assert.equal(lines.length, 0, "没设环境变量时连日志都不该有");

  const previous = process.env.PIFORGE_SUPERAGENT;
  process.env.PIFORGE_SUPERAGENT = "1";
  process.env.PIFORGE_SUPERAGENT_REPO = "acme/app";
  process.env.PIFORGE_SUPERAGENT_STATE_DIR = dir;
  try {
    // 现在会自动接线（spawnSubagent + 活会话）：在测试进程里能装上，所以这里应当启动而不是跳过。
    const second = await startSuperagentFromEnv((line) => lines.push(line), dir);
    assert.ok(second, "自动接线成功后应当启动");
    assert.match(lines.at(0) ?? "", /已启动/);
    await stopSuperagent();
  } finally {
    delete process.env.PIFORGE_SUPERAGENT_STATE_DIR;
    if (previous === undefined) { delete process.env.PIFORGE_SUPERAGENT; delete process.env.PIFORGE_SUPERAGENT_REPO; }
    else { process.env.PIFORGE_SUPERAGENT = previous; }
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("开了就跑：拉取 → 研判 → 工单，overview 能读到", async () => {
  const dir = mkdtempSync(join(tmpdir(), "superagent-run-"));
  const events: GitHubEvent[] = [{
    kind: "issue", repo: "acme/app", number: 5, title: "登录 500",
    body: "@pi-forge-bot", user: { login: "alice" }, at: AT,
  }];
  const runtime = await startSuperagent(
    {
      stateDir: dir, repo: "acme/app", agentLogins: ["pi-forge-bot"], allowed: ["alice"], bots: [], enabledRules: ["bug"],
      acceptMode: "auto", intervalMs: 60_000, client: { list: async () => ({ items: events, cursor: "c1" }) },
    },
    {
      complete: async () => JSON.stringify({ kind: "accept", title: "修登录 500", scope: "src/", rules: ["bug"] }),
      spawnSubagent: async () => ({ ok: true, text: "好了" }),
    },
  );
  await runtime.passes.tick();
  await new Promise((resolve) => setTimeout(resolve, 20)); // 研判是异步的
  await runtime.passes.tick();

  assert.equal(runtime.store.tickets.list().length, 1);
  // 第二个 tick 里 spawn 报了 ready，工单已结束：open=0、ended=1 才是对的。
  assert.deepEqual(superagentOverview()?.counts, { open: 0, ended: 1, decisions: 1 }, "overview 读的是当前运行中的那份");
  await stopSuperagent();
  assert.equal(superagentOverview(), undefined, "停了之后不该还能读到");
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test("registerSuperagentProviders 之后，环境变量启动会真的跑起来", async () => {
  const dir = mkdtempSync(join(tmpdir(), "superagent-env-"));
  const lines: string[] = [];
  // 先注册提供者、再开环境变量：否则注册时的"补启动"会跟下面的显式启动抢同一个库。
  registerSuperagentProviders({
    complete: async () => '{"kind":"ignore","reason":"不需要"}',
    spawnSubagent: async () => ({ ok: true, text: "" }),
  });
  process.env.PIFORGE_SUPERAGENT = "1";
  process.env.PIFORGE_SUPERAGENT_REPO = "acme/app";
  process.env.PIFORGE_SUPERAGENT_STATE_DIR = dir;
  process.env.PIFORGE_SUPERAGENT_MODE = "observe";
  try {
    const runtime = await startSuperagentFromEnv((line) => lines.push(line), dir);
    assert.ok(runtime, `应当启动，日志：${lines.join(" | ")}`);
    assert.match(lines.at(0) ?? "", /已启动 repo=acme\/app mode=observe/);
    await stopSuperagent();
  } finally {
    delete process.env.PIFORGE_SUPERAGENT;
    delete process.env.PIFORGE_SUPERAGENT_REPO;
    delete process.env.PIFORGE_SUPERAGENT_STATE_DIR;
    delete process.env.PIFORGE_SUPERAGENT_MODE;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
