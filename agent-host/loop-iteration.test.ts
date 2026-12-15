import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyPlan, saveProjectPlan } from "./project-plan.ts";
import { abortIteration, finishIteration, readIterations, startIteration } from "./loop-iteration.ts";
import { loadKnowledge } from "./loop-knowledge.ts";

function workspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-iteration-"));
  saveProjectPlan(dir, emptyPlan({ projectId: "p1", requirement: "旧需求", taskIds: ["t1"] }));
  mkdirSync(join(dir, ".pi", "tasks", "t1"), { recursive: true });
  writeFileSync(join(dir, ".pi", "tasks", "t1", "contract.json"), JSON.stringify({ version: 1 }), "utf8");
  return dir;
}

test("开新迭代：归档计划与契约、清掉当前计划、继承结论", () => {
  const dir = workspace();
  try {
    const started = startIteration(dir, { requirement: "新需求" });
    assert.equal(started.ok, true);
    if (!started.ok) return;
    assert.deepEqual(started.archived, ["project.json", "tasks/"]);
    assert.ok(existsSync(join(dir, ".pi", "iterations", started.record.id, "project.json")));
    assert.ok(existsSync(join(dir, ".pi", "iterations", started.record.id, "tasks", "t1", "contract.json")));
    assert.equal(existsSync(join(dir, ".pi", "project.json")), false, "归档成功后才清当前计划");
    assert.equal(started.inheritedKnowledge, 1);
    assert.match(loadKnowledge(dir)[0]?.summary ?? "", /旧需求/);
    assert.equal(readIterations(dir).current?.id, started.record.id);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("上一轮没结束 → 拒绝，不动磁盘", () => {
  const dir = workspace();
  try {
    const first = startIteration(dir, { requirement: "第一轮" });
    assert.equal(first.ok, true);
    const second = startIteration(dir, { requirement: "第二轮" });
    assert.equal(second.ok, false);
    if (second.ok) return;
    assert.equal(second.code, "E_ITERATION_OPEN");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("finish 后记账，再开新迭代会把上一轮移进 history", () => {
  const dir = workspace();
  try {
    const started = startIteration(dir, { requirement: "第一轮" });
    assert.equal(started.ok, true);
    if (!started.ok) return;
    finishIteration(dir, { outcome: "complete", verified: 3, total: 3 });
    const afterFinish = readIterations(dir);
    assert.equal(afterFinish.current?.outcome, "complete");
    assert.equal(afterFinish.current?.verified, 3);

    const second = startIteration(dir, { requirement: "第二轮" });
    assert.equal(second.ok, true);
    const ledger = readIterations(dir);
    assert.equal(ledger.history.length, 1);
    assert.equal(ledger.history[0].id, started.record.id);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("inherit=none 不写继承知识", () => {
  const dir = workspace();
  try {
    const started = startIteration(dir, { requirement: "新需求", inheritance: "none" });
    assert.equal(started.ok, true);
    if (!started.ok) return;
    assert.equal(started.inheritedKnowledge, 0);
    assert.equal(loadKnowledge(dir).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("空需求直接拒绝", () => {
  const dir = workspace();
  try {
    const started = startIteration(dir, { requirement: "   " });
    assert.equal(started.ok, false);
    assert.ok(existsSync(join(dir, ".pi", "project.json")), "拒绝时不能动当前计划");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("手动停止 Loop 关掉开着的那一轮，不覆盖已结束的结局", () => {
  const dir = workspace();
  try {
    const started = startIteration(dir, { requirement: "跑一轮", inheritance: "none" });
    assert.equal(started.ok, true);
    const aborted = abortIteration(dir);
    assert.equal(aborted?.outcome, "aborted");
    assert.notEqual(aborted?.finishedAt, null);
    const second = startIteration(dir, { requirement: "第二轮", inheritance: "none" });
    assert.equal(second.ok, true);
    finishIteration(dir, { outcome: "complete", verified: 1, total: 1 });
    assert.equal(abortIteration(dir)?.outcome, "complete");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
