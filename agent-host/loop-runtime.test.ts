import test from "node:test";
import assert from "node:assert/strict";
import type { OrchestratorTaskView } from "../contract/domains/orchestrator.ts";
import { toWorkerHandleResult } from "./loop-runtime.ts";

function viewOf(patch: Partial<OrchestratorTaskView>): OrchestratorTaskView {
  return {
    id: "w1",
    name: "worker",
    task: "do it",
    parentSessionId: "main",
    parentTaskId: null,
    status: "running",
    activity: "working",
    cwd: "D:/repo/wt",
    branchName: "task/a",
    repoRoot: "D:/repo",
    workerPid: 1,
    startedAt: 1,
    finishedAt: null,
    durationMs: 0,
    verified: false,
    output: "",
    toolCalls: [],
    filesChanged: [],
    verification: { verified: false, reason: "", evidence: [], checkedAt: 1 },
    allowBash: false,
    mergedAt: null,
    mergedCommit: null,
    ...patch,
  };
}

test("正常退出只是'交接完成'，不代表活干对了", () => {
  const result = toWorkerHandleResult(viewOf({ status: "exited" }));
  assert.equal(result.ok, true);
  assert.equal(result.crashed, undefined);
});

test("崩溃标 crashed：让 driver 走'不扣 attempt'那条分支", () => {
  const result = toWorkerHandleResult(viewOf({ status: "crashed", error: "spawn ENOENT" }));
  assert.equal(result.ok, false);
  assert.equal(result.crashed, true);
  assert.match(result.error ?? "", /ENOENT/);
});

test("超时把 running 快照交回来时不许标 crashed —— 它可能还活着", () => {
  for (const status of ["starting", "running"] as const) {
    const result = toWorkerHandleResult(viewOf({ status }));
    assert.equal(result.ok, false);
    assert.notEqual(result.crashed, true, `${status} 不该被当成崩溃`);
    assert.match(result.error ?? "", /超时/);
  }
});

test("被停止算普通失败，不是崩溃", () => {
  for (const status of ["stopping", "stopped"] as const) {
    const result = toWorkerHandleResult(viewOf({ status }));
    assert.equal(result.ok, false);
    assert.notEqual(result.crashed, true);
  }
});

test("记录消失按普通失败重派，不冒充崩溃", () => {
  const result = toWorkerHandleResult(null);
  assert.equal(result.ok, false);
  assert.notEqual(result.crashed, true);
  assert.match(result.error ?? "", /记录消失/);
});
