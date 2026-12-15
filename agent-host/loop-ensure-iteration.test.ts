import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureOpenIteration, finishIteration, readIterations } from "./loop-iteration.ts";
import { pendingApprovalTaskIds } from "./approval-gate.ts";
import { readLoopStatus } from "./loop-status.ts";

test("loop_run 没走 iteration_start 时，账本里也要有一条开着的轮次", () => {
  const cwd = mkdtempSync(join(tmpdir(), "loop-iter-"));
  try {
    const first = ensureOpenIteration(cwd, "把 loop 跑到底");
    assert.equal(first.finishedAt, null);
    assert.equal(first.requirement, "把 loop 跑到底");
    // 同一轮里重复调用不新开一条
    assert.equal(ensureOpenIteration(cwd, "别的诉求").id, first.id);

    finishIteration(cwd, { outcome: "complete", verified: 1, total: 1 });
    // 上一轮结束之后再跑，读出来是新一轮的开着记录
    const next = ensureOpenIteration(cwd, "第二轮");
    assert.notEqual(next.id, first.id);
    assert.equal(next.finishedAt, null);
    assert.equal(readIterations(cwd).current?.id, next.id);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("loop.status 带上待批任务 id（按钮要提示有人等批）", () => {
  const cwd = mkdtempSync(join(tmpdir(), "loop-status-"));
  try {
    assert.deepEqual(pendingApprovalTaskIds(cwd), []);
    assert.deepEqual(readLoopStatus(cwd).pendingApprovals, []);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
