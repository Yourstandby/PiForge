import test from "node:test";
import assert from "node:assert/strict";
import { loopEventToBoard } from "./loop-board.ts";

test("派活与验收进 task（可勾选的进度）", () => {
  assert.equal(loopEventToBoard({ type: "dispatch", taskId: "t1", attempt: 1, retryMode: null })?.kind, "task");
  assert.equal(
    loopEventToBoard({ type: "verify", taskId: "t1", ok: true, fingerprint: "", commands: 2 })?.kind,
    "task",
  );
});

test("需要人动手的三件事进 question", () => {
  assert.equal(
    loopEventToBoard({ type: "awaiting-approval", taskId: "t1", reason: "看产物", artifact: "README.md" })?.kind,
    "question",
  );
  assert.equal(
    loopEventToBoard({ type: "review", taskId: "t1", action: "escalate", detail: "改不动" })?.kind,
    "question",
  );
  assert.equal(
    loopEventToBoard({
      type: "capability-gap",
      taskId: "t1",
      gaps: [{ kind: "tool", name: "bash", evidence: "not granted" }],
      capabilities: { tools: [], mcp: [], skills: [] },
      autoRepair: false,
    })?.kind,
    "question",
  );
});

test("产物缺失进 artifact，自动补能力只进 note", () => {
  assert.equal(
    loopEventToBoard({ type: "artifact-missing", taskId: "t1", problems: ["缺失 README.md"], fingerprint: "artifact:缺失" })?.kind,
    "artifact",
  );
  assert.equal(
    loopEventToBoard({
      type: "capability-gap",
      taskId: "t1",
      gaps: [{ kind: "tool", name: "bash", evidence: "not granted" }],
      capabilities: { tools: ["bash"], mcp: [], skills: [] },
      autoRepair: true,
    })?.kind,
    "note",
  );
});

test("回退要带上目标与深度，方便人看懂为什么重做", () => {
  const line = loopEventToBoard({
    type: "goto",
    taskId: "t2",
    target: "t1",
    depth: 1,
    reason: "指纹不符",
    reopened: ["t2"],
  });
  assert.equal(line?.kind, "note");
  assert.match(line?.text ?? "", /t1/);
  assert.deepEqual(line?.refs, ["t2", "t1"]);
});

test("长文本截断，不留超长行", () => {
  const line = loopEventToBoard({ type: "dispatch-failed", taskId: "t1", crashed: false, reason: "x".repeat(5000) });
  assert.ok((line?.text.length ?? 0) <= 801);
});
