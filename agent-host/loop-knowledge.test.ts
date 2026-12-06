import test from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendKnowledge, loadKnowledge, renderKnowledge, summarizeCompletion } from "./loop-knowledge.ts";

function workspace(): string {
  return mkdtempSync(join(tmpdir(), "pi-knowledge-"));
}

test("只追加、按时间取最近几条", () => {
  const dir = workspace();
  try {
    appendKnowledge(dir, { taskId: "t1", attempt: 1, summary: "建了包结构", commands: ["node --test"] });
    appendKnowledge(dir, { taskId: "t2", attempt: 2, summary: "补了路由", commands: [] });
    const notes = loadKnowledge(dir, 1);
    assert.equal(notes.length, 1);
    assert.equal(notes[0].taskId, "t2");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("坏行不丢整段历史", () => {
  const dir = workspace();
  try {
    appendKnowledge(dir, { taskId: "t1", attempt: 1, summary: "a", commands: [] });
    appendFileSync(join(dir, ".pi", "knowledge.jsonl"), "{bad\n");
    appendKnowledge(dir, { taskId: "t2", attempt: 1, summary: "b", commands: [] });
    assert.deepEqual(loadKnowledge(dir).map((note) => note.taskId), ["t1", "t2"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("渲染成只读事实，不写成指令", () => {
  const lines = renderKnowledge([
    { taskId: "t1", attempt: 2, summary: "已经建好包结构", commands: ["node --test"], at: 0 },
  ]);
  const text = lines.join("\n");
  assert.match(text, /别重做/);
  assert.match(text, /t1/);
  assert.match(text, /第 2 轮/);
});

test("没有知识时不占上下文", () => {
  assert.deepEqual(renderKnowledge([]), []);
});

test("结论文案：有报告用报告，没有就退回命令摘要", () => {
  assert.equal(summarizeCompletion({ taskId: "t1", attempt: 1, commands: ["x"], report: " 做了 A " }), "做了 A");
  assert.equal(summarizeCompletion({ taskId: "t1", attempt: 1, commands: ["node --test"] }), "已通过：node --test");
});
