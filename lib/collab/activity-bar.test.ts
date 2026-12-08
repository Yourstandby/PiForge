import test from "node:test";
import assert from "node:assert/strict";
import type { SubagentView } from "@contract/domains/subagents";
import { buildView } from "./model.ts";

/**
 * 状态条「在跑 / 卡住」的心跳守卫（只测派生层）。
 *
 * 曾经出现过「1 个在跑 · 可能卡住 4990h55m」：状态条拿 startedAt 当心跳，
 * 算出的是**本轮已跑时长**并一直往上长。两个后果一起发作 ——
 *  1. 读数是「已跑多久」而不是「多久没动」，印出来是 4990 小时这种不可能的数；
 *  2. 只要跑满阈值就永久变红，有新活动也撤不掉。
 *
 * 这里钉死派生层的不变量：lastActiveAt = 最近一次工具/思考的时刻。
 * pickActiveAgents 的 quietMs / elapsedMs 与 isStalled 全部由它算出，
 * 渲染层（.tsx 不能进 node:test）不再持有第二份判定。
 */

const NOW = 10 * 60 * 60 * 1000;
const START = NOW - 3 * 24 * 60 * 60 * 1000; // 三天前开的一轮

function subagent(overrides: Partial<SubagentView> & { id: string; name: string }): SubagentView {
  return {
    task: "拆解任务",
    parentSessionId: "s1",
    status: "running",
    startedAt: START,
    endedAt: null,
    durationMs: 0,
    output: "",
    toolCalls: [],
    ...overrides,
  };
}

function lastActiveAt(input: Parameters<typeof buildView>[0], id: string): number {
  const agent = buildView(input).agents.find((item) => item.id === id);
  assert.ok(agent, "在跑的 Agent 必须在视图里");
  return agent!.lastActiveAt;
}

test("跑很久但一直在动：心跳跟着工具走，不是本轮已跑时长", () => {
  const at = lastActiveAt(
    {
      now: NOW,
      sessionId: "s1",
      subagents: [
        subagent({
          id: "a",
          name: "Coder",
          toolCalls: [{ id: "t1", name: "bash", status: "ok", startedAt: NOW - 5_000, endedAt: NOW - 4_000 }],
        }),
      ],
      fleet: [],
      board: [],
    },
    "a",
  );
  assert.equal(at, NOW - 4_000, "取收尾时刻，不是 startedAt（三天前）");
  assert.equal(NOW - at, 4_000, "静默 4s：远低于停滞阈值");
});

test("一条都没动过的新 Agent：心跳退回 startedAt，不提前变红", () => {
  const at = lastActiveAt(
    { now: NOW, sessionId: "s1", subagents: [subagent({ id: "b", name: "QA", startedAt: NOW - 1_000 })], fleet: [], board: [] },
    "b",
  );
  assert.equal(at, NOW - 1_000);
});

test("停滞可恢复：新活动把心跳推到现在，红点自己撤掉", () => {
  const stale = lastActiveAt(
    { now: NOW, sessionId: "s1", subagents: [subagent({ id: "a", name: "Coder" })], fleet: [], board: [] },
    "a",
  );
  assert.equal(stale, START, "没有任何活动 → 停在 startedAt");

  const fresh = lastActiveAt(
    {
      now: NOW,
      sessionId: "s1",
      subagents: [
        subagent({
          id: "a",
          name: "Coder",
          toolCalls: [{ id: "t2", name: "bash", status: "running", startedAt: NOW - 2_000, endedAt: null }],
        }),
      ],
      fleet: [],
      board: [],
    },
    "a",
  );
  assert.equal(fresh, NOW - 2_000);
});

test("思考与工具取最大值：落定一轮也算动了", () => {
  const at = lastActiveAt(
    {
      now: NOW,
      sessionId: "s1",
      subagents: [
        subagent({
          id: "a",
          name: "Coder",
          toolCalls: [{ id: "t1", name: "bash", status: "ok", startedAt: NOW - 90_000, endedAt: NOW - 80_000 }],
          thoughts: [{ at: NOW - 1_000, turn: 2, thinking: "…" }],
        }),
      ],
      fleet: [],
      board: [],
    },
    "a",
  );
  assert.equal(at, NOW - 1_000);
});

test("占位席位不制造心跳：空位不是 Agent", () => {
  const view = buildView({ now: NOW, sessionId: "s1", subagents: [], fleet: [], board: [], team: true });
  const seats = view.agents.filter((agent) => agent.placeholder);
  assert.ok(seats.length > 0, "team=true 时应有默认席位");
  assert.ok(seats.every((seat) => seat.lastActiveAt === 0));
});
