import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  DEFAULT_GIT_WORKER_IDLE_MS,
  GIT_WORKER_IDLE_ENV,
  hasGitStatusWorker,
  resetGitStatusWorkerForTest,
  resolveGitWorkerIdleMs,
  scanGitStatusInWorker,
} from "./git-status-worker.ts";

test("空闲回收阈值：默认 60s，环境变量可覆盖，非法值回落", () => {
  assert.equal(resolveGitWorkerIdleMs({}), DEFAULT_GIT_WORKER_IDLE_MS);
  assert.equal(resolveGitWorkerIdleMs({ [GIT_WORKER_IDLE_ENV]: "0" }), 0);
  assert.equal(resolveGitWorkerIdleMs({ [GIT_WORKER_IDLE_ENV]: "150" }), 150);
  for (const bad of ["-1", "abc", "1.5", " "]) {
    assert.equal(
      resolveGitWorkerIdleMs({ [GIT_WORKER_IDLE_ENV]: bad }),
      DEFAULT_GIT_WORKER_IDLE_MS,
      `非法值 ${JSON.stringify(bad)} 必须回落默认`,
    );
  }
});

test("worker 空闲后退出并把内存还回去，下一次扫描重新拉起", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-git-worker-"));
  resetGitStatusWorkerForTest();
  process.env[GIT_WORKER_IDLE_ENV] = "80";
  try {
    const first = await scanGitStatusInWorker(dir);
    assert.ok(first, "非 git 目录也要拿到结果对象（notRepo），不能是 null");
    assert.equal(first.ok, false);
    assert.equal(hasGitStatusWorker(), true, "扫描后 worker 常驻，省掉下一次 100–150ms 启动税");

    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.equal(hasGitStatusWorker(), false, "空闲超过阈值必须退出（≈14MB 还回去）");

    const second = await scanGitStatusInWorker(dir);
    assert.ok(second, "回收后下一次扫描要能重新拉起 worker");
  } finally {
    delete process.env[GIT_WORKER_IDLE_ENV];
    resetGitStatusWorkerForTest();
    rmSync(dir, { recursive: true, force: true });
  }
});
