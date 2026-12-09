
/**
 * 子 Agent 开场写的那条 claim（refs 只有 subagent:<id>）不是交付声明，
 * 但它现在也走 claim 分支 —— 这里钉住"没有 task ref 就不产生卡片"，
 * 否则每派一个人，清单里就多出一条「开始 · …」的假任务。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildView } from "./model.ts";

const NOW = 1_700_000_000_000;

test("子 Agent 开场的 claim 不进交付清单", () => {
  const view = buildView({
    now: NOW,
    sessionId: "s1",
    subagents: [],
    fleet: [],
    board: [
      {
        seq: 2,
        at: NOW,
        kind: "claim" as const,
        text: "开始 · 修文案",
        refs: ["subagent:sub:c1"],
        author: { id: "sub:c1", name: "Coder", role: "subagent" as const },
      },
    ],
  });
  assert.equal(view.tasks.length, 0, "开场 claim 没有 task ref，不该长成交付项");
});

/**
 * Host 派子 Agent 时自己写的那条 task（refs = ["task:<agentId>", "seat:<id>"]）才是真声明。
 * 这是 board-dispatch / subagents 的实际写法，也是右栏空白的另一半原因。
 */
test("Host 派活写的 task ref 会进清单，交付后打勾", () => {
  const view = buildView({
    now: NOW,
    sessionId: "s1",
    subagents: [],
    fleet: [],
    board: [
      {
        seq: 2,
        at: NOW,
        kind: "task" as const,
        text: "Coder · 修文案",
        refs: ["task:sub-c1", "seat:coder"],
        author: { id: "sub:c1", name: "Coder", role: "subagent" as const },
      },
      {
        seq: 3,
        at: NOW,
        kind: "artifact" as const,
        text: "改完了",
        refs: ["task:sub-c1"],
        author: { id: "sub:c1", name: "Coder", role: "subagent" as const },
      },
    ],
  });
  assert.equal(view.tasks.length, 1);
  assert.equal(view.tasks[0]!.id, "sub-c1");
  assert.equal(view.tasks[0]!.done, true);
});
