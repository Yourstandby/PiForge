import { test } from "node:test";
import assert from "node:assert/strict";
import { buildDispatchMessage, resolveIntent } from "./dispatch.ts";
import { DISPATCH_HINT_ACT, DISPATCH_HINT_ASK, isDispatchWrapper } from "./dispatch-hints.ts";
import type { BoardEntry } from "@contract/domains/board";

function entry(text: string, kind: BoardEntry["kind"] = "note"): BoardEntry {
  return { seq: 1, at: 0, text, kind, authorId: "user", author: { id: "you", name: "You", role: "user" } } as BoardEntry;
}

/** 这三个词正是被旧词表漏掉、让面板连着几轮不出活的真实请求。 */
for (const text of ["完成剩余待办", "修复，优化", "继续"]) {
  test("没命中词表的派活也是 act：" + text, () => {
    assert.equal(resolveIntent(entry(text)), "act");
    assert.ok(buildDispatchMessage(entry(text)).includes("允许 spawn_agent"), "要放行动手");
    assert.equal(buildDispatchMessage(entry(text)).includes("不要 spawn_agent"), false);
  });
}

test("问句与显式 ask 仍然冻结手脚", () => {
  assert.equal(resolveIntent(entry("子agent现在最大token有限制吗？")), "ask");
  assert.equal(resolveIntent(entry("为什么？")), "ask");
  assert.equal(resolveIntent(entry("完成剩余待办"), "ask"), "ask", "显式意图优先于词表");
  assert.ok(buildDispatchMessage(entry("完成剩余待办"), 0, "ask").includes("不要拆解任务"));
});

test("显式 act 覆盖疑问句：人按了回车就是派活", () => {
  const message = buildDispatchMessage(entry("这个能不能修一下？"), 0, "act");
  assert.ok(message.includes("允许 spawn_agent"));
});

test("文案与判定同源：两句指令都能被 isDispatchWrapper 认出", () => {
  assert.equal(isDispatchWrapper(DISPATCH_HINT_ACT), true);
  assert.equal(isDispatchWrapper(DISPATCH_HINT_ASK), true);
  assert.equal(isDispatchWrapper("帮我看看登录为什么挂了"), false, "人的原话不该被当成机器指令");
});
