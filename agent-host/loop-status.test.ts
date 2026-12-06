import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyPlan, saveProjectPlan } from "./project-plan.ts";
import { startIteration } from "./loop-iteration.ts";
import { appendSessionRecord } from "./loop-session-log.ts";
import { readLoopStatus, readTaskSummaries } from "./loop-status.ts";

function workspace(): string {
  return mkdtempSync(join(tmpdir(), "pi-loop-status-"));
}

test("没有 .pi 时返回空快照，不抛错", () => {
  const dir = workspace();
  try {
    const status = readLoopStatus(dir);
    assert.equal(status.iteration.current, null);
    assert.deepEqual(status.tasks, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("每任务最近一轮：指纹、通过与否、轮次、技能名", () => {
  const dir = workspace();
  try {
    appendSessionRecord(dir, "t1", {
      event: "dispatch",
      attempt: 2,
      skills: ["- rust-anything：移植（/x/SKILL.md）"],
    });
    appendSessionRecord(dir, "t1", { event: "verify", attempt: 2, ok: false, fingerprint: "fp-1" });
    appendSessionRecord(dir, "t2", { event: "dispatch", attempt: 1 });
    appendSessionRecord(dir, "t2", { event: "verify", attempt: 1, ok: true, fingerprint: "" });

    const summaries = readTaskSummaries(dir);
    assert.deepEqual(summaries.map((item) => item.taskId), ["t1", "t2"]);
    assert.equal(summaries[0].lastOk, false);
    assert.equal(summaries[0].lastFingerprint, "fp-1");
    assert.equal(summaries[0].rounds, 1);
    assert.deepEqual(summaries[0].skills, ["rust-anything"]);
    assert.equal(summaries[1].lastOk, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("迭代账本透出来（面板靠它画 top bar）", () => {
  const dir = workspace();
  try {
    saveProjectPlan(dir, emptyPlan({ projectId: "p1", requirement: "第一轮", taskIds: ["t1"] }));
    const started = startIteration(dir, { requirement: "第二轮" });
    assert.equal(started.ok, true);
    const status = readLoopStatus(dir);
    assert.equal(status.iteration.current?.requirement, "第二轮");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("任务目录里没有 session 的不出现（不给 UI 造空行）", () => {
  const dir = workspace();
  try {
    mkdirSync(join(dir, ".pi", "tasks", "t9"), { recursive: true });
    assert.deepEqual(readTaskSummaries(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
