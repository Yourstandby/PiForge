import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureSuperagentStarted, registerSuperagentProviders, stopSuperagent, superagentOverview } from "./service.ts";

test("没开环境变量：ensure 返回 undefined，不启动、不抛", async () => {
  const dir = mkdtempSync(join(tmpdir(), "superagent-ensure-"));
  const runtime = await ensureSuperagentStarted(() => {}, dir);
  assert.equal(runtime, undefined);
  assert.equal(superagentOverview(), undefined);
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test("开了且有提供者：ensure 真的启动，重复调用复用同一份", async () => {
  const dir = mkdtempSync(join(tmpdir(), "superagent-ensure2-"));
  process.env.PIFORGE_SUPERAGENT = "1";
  process.env.PIFORGE_SUPERAGENT_REPO = "acme/app";
  process.env.PIFORGE_SUPERAGENT_STATE_DIR = dir;
  registerSuperagentProviders({
    complete: async () => "{}",
    spawnSubagent: async () => ({ ok: true, text: "" }),
  });
  try {
    const first = await ensureSuperagentStarted(() => {}, dir);
    const second = await ensureSuperagentStarted(() => {}, dir);
    assert.ok(first);
    assert.equal(second, first, "重复 ensure 必须复用同一个 runtime（两个写者会毁库）");
    await stopSuperagent();
  } finally {
    delete process.env.PIFORGE_SUPERAGENT;
    delete process.env.PIFORGE_SUPERAGENT_REPO;
    delete process.env.PIFORGE_SUPERAGENT_STATE_DIR;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
