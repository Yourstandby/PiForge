import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkOrchestratorWorkerEntry, resolveOrchestratorWorkerEntry } from "./orchestrator.ts";

test("worker 入口与 Host 同目录，名字是 orchestrator-worker.js", () => {
  const entry = resolveOrchestratorWorkerEntry();
  assert.equal(entry.split(/[\\/]/).pop(), "orchestrator-worker.js");
  assert.equal(entry, fileURLToPath(new URL("./orchestrator-worker.js", import.meta.url)));
});

test("入口存在时没有任何抱怨", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-orch-entry-"));
  try {
    const entry = join(dir, "orchestrator-worker.js");
    writeFileSync(entry, "// stub\n");
    assert.equal(checkOrchestratorWorkerEntry(entry), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("只有 .ts 源码兄弟时放行（源码树里跑测试）", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-orch-entry-"));
  try {
    const entry = join(dir, "orchestrator-worker.js");
    writeFileSync(entry.replace(/\.js$/, ".ts"), "// source\n");
    assert.equal(checkOrchestratorWorkerEntry(entry), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("入口缺失时给出可执行的原因，而不是让子进程 MODULE_NOT_FOUND", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-orch-entry-"));
  try {
    const message = checkOrchestratorWorkerEntry(join(dir, "orchestrator-worker.js"));
    assert.ok(message, "missing entry 必须返回说明");
    assert.match(message!, /orchestrator-worker\.js/);
    assert.match(message!, /build:agent-host/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
