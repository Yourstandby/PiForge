import test from "node:test";
import assert from "node:assert/strict";
import { buildView } from "./model.ts";
import { activeSubagents, realSubagents } from "./recruit.ts";

const view = (over: Partial<Parameters<typeof buildView>[0]> = {}) =>
  buildView({ sessionId: "s1", subagents: [], fleet: [], board: [], team: true, ...over });

test("默认席位是空位：全部带 placeholder，不占招募名额", () => {
  const seats = view().agents.filter((agent) => agent.id.startsWith("seat:"));
  assert.equal(seats.length, 4);
  for (const seat of seats) assert.equal(seat.placeholder, true, seat.name + " 没标 placeholder");
  assert.equal(activeSubagents(view().agents).length, 0);
});

test("fleet 不占本会话的招募名额", () => {
  const v = view({
    fleet: [
      {
        id: "f1", name: "Fleet A", parentSessionId: "s1", status: "running", task: "远端",
        activity: "working", startedAt: 1, lastActivityAt: 1, endedAt: null, durationMs: 0,
        finishedAt: null, verified: false, turns: 0, output: "", toolCalls: [],
        verification: { verified: false, checkedAt: 0, reason: "", evidence: [] },
      },
    ],
  });
  assert.equal(v.agents.filter((a) => a.seat === "fleet").length, 1);
  assert.equal(realSubagents(v.agents).length, 0);
  assert.equal(activeSubagents(v.agents).length, 0);
});

test("只有真实派出的在跑 subagent 才占名额", () => {
  const v = view({
    subagents: [
      { id: "a", name: "agent-1", parentSessionId: "s1", status: "running", task: "t", startedAt: 1, endedAt: null, durationMs: 0, output: "", toolCalls: [] },
      { id: "b", name: "agent-2", parentSessionId: "s1", status: "completed", task: "t", startedAt: 1, endedAt: 2, durationMs: 1, output: "", toolCalls: [] },
    ],
  });
  assert.equal(realSubagents(v.agents).length, 2);
  assert.equal(activeSubagents(v.agents).length, 1, "已完成的那个不该继续占名额");
});
