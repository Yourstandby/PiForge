import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyPlan, loadProjectPlan, saveProjectPlan } from "./project-plan.ts";
import { requestApproval, pendingApprovalTaskIds } from "./approval-gate.ts";
import { decideLoopTask } from "./loop-decide.ts";
import { pendingFeedback } from "./feedback-ledger.ts";

function workspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-loop-decide-"));
  saveProjectPlan(dir, emptyPlan({ projectId: "p1", requirement: "r", taskIds: ["t1"] }));
  return dir;
}

test("批准：清掉待批并标记 verified（面板与工具同一份逻辑）", () => {
  const dir = workspace();
  try {
    requestApproval(dir, { taskId: "t1", reason: "看产物", artifact: "README.md" });
    const result = decideLoopTask(dir, { taskId: "t1", decision: "approve" });
    assert.equal(result.ok, true);
    assert.equal(pendingApprovalTaskIds(dir).length, 0);
    const loaded = loadProjectPlan(dir);
    assert.equal(loaded?.ok, true);
    if (!loaded || !loaded.ok) return;
    assert.equal(loaded.plan.nodes[0].status, "verified");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("打回：意见进账本、节点回到 pending、不扣 attempt", () => {
  const dir = workspace();
  try {
    const result = decideLoopTask(dir, { taskId: "t1", decision: "reject", feedback: "README 补启动命令" });
    assert.equal(result.ok, true);
    const loaded = loadProjectPlan(dir);
    assert.equal(loaded?.ok, true);
    if (!loaded || !loaded.ok) return;
    assert.equal(loaded.plan.nodes[0].status, "pending");
    assert.equal(loaded.plan.nodes[0].attempt, 0);
    assert.match(pendingFeedback(dir, "t1")[0]?.text ?? "", /启动命令/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("打回不写理由 → 拒绝，且不改变任何状态", () => {
  const dir = workspace();
  try {
    const result = decideLoopTask(dir, { taskId: "t1", decision: "reject" });
    assert.equal(result.ok, false);
    const loaded = loadProjectPlan(dir);
    assert.equal(loaded?.ok, true);
    if (!loaded || !loaded.ok) return;
    assert.equal(loaded.plan.nodes[0].status, "pending");
    assert.equal(pendingFeedback(dir, "t1").length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("没有计划 / 没有这个任务 → 明确报错，不写盘", () => {
  const empty = mkdtempSync(join(tmpdir(), "pi-loop-decide-empty-"));
  try {
    assert.equal(decideLoopTask(empty, { taskId: "t1", decision: "approve" }).ok, false);
    assert.equal(existsSync(join(empty, ".pi", "project.json")), false);
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }

  const dir = workspace();
  try {
    const missing = decideLoopTask(dir, { taskId: "nope", decision: "approve" });
    assert.equal(missing.ok, false);
    if (missing.ok) return;
    assert.equal(missing.code, "E_NO_TASK");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("任务 id 不合法 → 拒绝（防止路径穿越写坏别的目录）", () => {
  const dir = workspace();
  try {
    const result = decideLoopTask(dir, { taskId: "../x", decision: "approve" });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.code, "E_INVALID_TASK_ID");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
