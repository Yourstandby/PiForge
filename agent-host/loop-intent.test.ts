import test from "node:test";
import assert from "node:assert/strict";
import { classifyLoopIntent, renderIntent } from "./loop-intent.ts";

test("新需求 → 开新迭代", () => {
  const result = classifyLoopIntent("下一轮加个导出 Excel 的功能");
  assert.equal(result.intent, "new-iteration");
  assert.equal(result.action, "start-iteration");
});

test("继续修 → 回到任务，并抽出台任务 id", () => {
  const result = classifyLoopIntent("t2 的验收还是红的，继续改一下");
  assert.equal(result.intent, "continue");
  assert.equal(result.action, "reopen-task");
  assert.equal(result.taskIdHint, "t2");
});

test("提问 → 答疑", () => {
  assert.equal(classifyLoopIntent("为什么选这个方案？").intent, "question");
});

test("说不清 → 要求澄清，而不是猜", () => {
  const result = classifyLoopIntent("嗯");
  assert.equal(result.intent, "unclear");
  assert.equal(result.action, "clarify");
});

test("空输入不猜", () => {
  assert.equal(classifyLoopIntent("   ").action, "clarify");
});

test("渲染带上动作与理由", () => {
  const text = renderIntent({ intent: "continue", action: "reopen-task", confidence: 0.8, reason: "r", taskIdHint: "t1" });
  assert.match(text, /回到已有任务重做/);
  assert.match(text, /t1/);
});
