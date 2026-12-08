import test from "node:test";
import assert from "node:assert/strict";
import { buildView } from "./model.ts";
import { TEAM_SEATS } from "./team.ts";
import { activeSubagents, realSubagents, recruitBlocked, resolveRecruitLimits } from "./recruit.ts";

const view = (over: Partial<Parameters<typeof buildView>[0]> = {}) =>
  buildView({ now: 1_000_000, sessionId: "s1", subagents: [], fleet: [], board: [], team: true, ...over });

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

test("限额两档独立：席位 4 不占名额，招募另配 4，合计 8", () => {
  const limits = resolveRecruitLimits(null);
  assert.equal(limits.seatSlots, TEAM_SEATS.length);
  assert.equal(limits.seatSlots, 4);
  assert.equal(limits.recruitSlots, 4);
  assert.equal(limits.perParent, 8, "perParent = 席位 + 招募，不是魔法数");
  assert.equal(limits.globalSlots, 12);
});

test("限额可被宿主设置覆盖，非法值退回默认并夹在 1–32", () => {
  assert.equal(resolveRecruitLimits({ collabRecruitSlots: 6 }).perParent, 10);
  assert.equal(resolveRecruitLimits({ collabGlobalSlots: 20 }).globalSlots, 20);
  assert.equal(resolveRecruitLimits({ collabRecruitSlots: 999 }).recruitSlots, 32);
  assert.equal(resolveRecruitLimits({ collabRecruitSlots: 0 }).recruitSlots, 1, "低于下限夹到 1");
  assert.equal(resolveRecruitLimits({ collabRecruitSlots: 3.5 }).recruitSlots, 4);
  assert.equal(resolveRecruitLimits({ collabRecruitSlots: null }).recruitSlots, 4);
});

test("名额判断：先本会话上限，再全局上限", () => {
  const limits = resolveRecruitLimits(null);
  assert.equal(recruitBlocked(0, limits), null);
  assert.equal(recruitBlocked(7, limits), null, "7 个在跑仍可派第 8 个");
  assert.equal(recruitBlocked(8, limits), "limitParent");
  const tight = { ...limits, perParent: 4, globalSlots: 4 };
  assert.equal(recruitBlocked(4, tight), "limitParent", "本会话先拦");
});

