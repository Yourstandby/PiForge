import test from "node:test";
import assert from "node:assert/strict";
import { buildView } from "./model.ts";
import { flowOf } from "./model.ts";

/**
 * 「信息过线」传送点的判定守卫。
 *
 * 派活 = 往下（绿），收工返还 = 往上（蓝）。这条判定错了的两种表现都很糟：
 * 常亮 → 整块板子永远在闪；永不触发 → 人看不出"我派的活到底有没有人接"。
 * 所以钉死：只在事件窗口内、只对真实 Agent、占位席位永不参与。
 */

const NOW = 10_000_000;

function agent(over: Partial<Parameters<typeof flowOf>[0]> = {}) {
  return {
    placeholder: false,
    state: "active" as const,
    startedAt: NOW - 600_000,
    endedAt: null,
    lastActiveAt: NOW - 600_000,
    ...over,
  };
}

test("刚入场：往下发（绿），一次", () => {
  assert.equal(flowOf(agent({ startedAt: NOW - 300 }), NOW), "down");
});

test("刚收工：往回交（蓝），优先于 down", () => {
  assert.equal(flowOf(agent({ endedAt: NOW - 300, state: "archived" }), NOW), "up");
});

test("窗口之外一律不播：不能常亮", () => {
  assert.equal(flowOf(agent(), NOW), null);
  assert.equal(flowOf(agent({ endedAt: NOW - 60_000, state: "archived" }), NOW), null);
});

test("占位席位永不参与：那是空位不是 Agent", () => {
  assert.equal(flowOf(agent({ placeholder: true, startedAt: NOW - 100 }), NOW), null);
});

test("真实视图里：刚派出去的子 Agent 拿到 down", () => {
  const view = buildView({
    now: NOW,
    sessionId: "s1",
    board: [],
    fleet: [],
    subagents: [{
      id: "a1",
      name: "Coder",
      task: "改文件",
      parentSessionId: "s1",
      status: "running",
      startedAt: NOW - 200,
      endedAt: null,
      durationMs: 0,
      output: "",
      toolCalls: [],
    }],
  });
  const coder = view.agents.find((item) => item.id === "a1")!;
  assert.equal(flowOf(coder, NOW), "down");
});
