/**
 * 右栏任务流的联动：黑板上的派活必须变成一张卡。
 *
 * 这里的 bug 是「左栏有人在跑、右栏说还没有派活」。根因不是 UI 没刷新，而是
 * 派生的入口只认一种写法：带 `task:<id>` ref 的 task 记录。按席位派单走的是
 * claim 记录 + 结构化 assign 字段，完全没有 task ref —— 于是派了一个 Coder 出去
 * 干活，任务流仍然是空的。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildView } from "./model.ts";

const NOW = 1_700_000_000_000;

function assignEntry(seat: string, task: string, seq = 2) {
  return {
    seq,
    at: NOW,
    kind: "claim" as const,
    text: "派给 " + seat + "：" + task,
    authorId: "session:s1",
    author: { id: "session:s1", name: "Director", role: "parent" as const },
    assign: [{ seat, task }],
  };
}

test("结构化派活（claim + assign 字段）要长成交付清单的一条", () => {
  const view = buildView({ now: NOW, sessionId: "s1", subagents: [], fleet: [], board: [assignEntry("Coder", "修文案")] });
  assert.equal(view.tasks.length, 1, "右栏任务流不能是空的");
  assert.equal(view.tasks[0]!.label, "修文案");
  assert.equal(view.tasks[0]!.done, false);
});

test("同一条派活重复写板不会长出两条", () => {
  const view = buildView({
    now: NOW,
    sessionId: "s1",
    subagents: [],
    fleet: [],
    board: [assignEntry("Coder", "修文案", 2), assignEntry("Coder", "修文案", 3)],
  });
  assert.equal(view.tasks.length, 1);
});

test("两个席位各派一条 → 两条，各自可独立勾选", () => {
  const view = buildView({
    now: NOW,
    sessionId: "s1",
    subagents: [],
    fleet: [],
    board: [
      assignEntry("Coder", "改 model.ts", 2),
      assignEntry("UI", "调样式", 3),
      /** 交付 Coder 那条：同 ref 的 artifact 收口。 */
      {
        seq: 4,
        at: NOW,
        kind: "artifact" as const,
        text: "改完了",
        refs: ["task:assign:coder"],
        author: { id: "sub:c1", name: "Coder", role: "subagent" as const },
      },
    ],
  });
  assert.equal(view.tasks.length, 2);
  assert.equal(view.tasks.find((row) => row.id === "assign:coder")!.done, true, "交付过的要打勾");
  assert.equal(view.tasks.find((row) => row.id === "assign:ui")!.done, false);
});
