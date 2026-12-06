import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  decideApproval,
  pendingApprovalTaskIds,
  pendingApprovals,
  readApprovals,
  requestApproval,
  requiresHumanApproval,
} from "./approval-gate.ts";

function workspace(): string {
  return mkdtempSync(join(tmpdir(), "pi-approval-"));
}

test("挂起 → 待批 → 批准后清空", () => {
  const dir = workspace();
  try {
    requestApproval(dir, { taskId: "t1", reason: "看产物", artifact: "README.md" });
    assert.deepEqual(pendingApprovalTaskIds(dir), ["t1"]);
    assert.equal(pendingApprovals(dir)[0].artifact, "README.md");

    const decided = decideApproval(dir, "t1", "approve");
    assert.equal(decided.ok, true);
    assert.equal(decided.wasPending, true);
    assert.deepEqual(pendingApprovalTaskIds(dir), []);
    assert.equal(readApprovals(dir).decided.at(-1)?.decision, "approve");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("打回必须写理由", () => {
  const dir = workspace();
  try {
    requestApproval(dir, { taskId: "t1", reason: "看产物", artifact: "" });
    const rejected = decideApproval(dir, "t1", "reject", "  ");
    assert.equal(rejected.ok, false);
    assert.deepEqual(pendingApprovalTaskIds(dir), ["t1"], "没理由的打回不能把请求吞掉");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("没有挂起请求也允许提前批复（人可能先看到问题）", () => {
  const dir = workspace();
  try {
    const decided = decideApproval(dir, "t9", "approve");
    assert.equal(decided.ok, true);
    assert.equal(decided.wasPending, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("审批文件坏了不卡死：当作没有待批", () => {
  const dir = workspace();
  try {
    mkdirSync(join(dir, ".pi"), { recursive: true });
    writeFileSync(join(dir, ".pi", "approvals.json"), "{oops", "utf8");
    assert.deepEqual(pendingApprovals(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("契约写 approval: human 才要人批（顶层或切片）", () => {
  const dir = workspace();
  try {
    mkdirSync(join(dir, ".pi", "tasks", "t1"), { recursive: true });
    writeFileSync(join(dir, ".pi", "tasks", "t1", "contract.json"), JSON.stringify({ version: 1, approval: "human" }), "utf8");
    assert.equal(requiresHumanApproval(dir, "t1"), true);

    mkdirSync(join(dir, ".pi", "tasks", "t2"), { recursive: true });
    writeFileSync(join(dir, ".pi", "tasks", "t2", "contract.json"), JSON.stringify({ version: 1, slices: [{ id: "w1", approval: "human" }] }), "utf8");
    assert.equal(requiresHumanApproval(dir, "t2"), true);

    mkdirSync(join(dir, ".pi", "tasks", "t3"), { recursive: true });
    writeFileSync(join(dir, ".pi", "tasks", "t3", "contract.json"), JSON.stringify({ version: 1, slices: [] }), "utf8");
    assert.equal(requiresHumanApproval(dir, "t3"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
