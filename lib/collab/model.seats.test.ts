import test from "node:test";
import assert from "node:assert/strict";
import { buildView } from "./model.ts";
import { TEAM_SEATS } from "./team.ts";

test("team:true 时渲染默认席位；team 不传则不渲染", () => {
  const withSeats = buildView({ sessionId: "s1", sessionTitle: "主", subagents: [], fleet: [], board: [], team: true });
  const ids = withSeats.agents.map((agent) => agent.id);
  for (const seat of TEAM_SEATS) assert.ok(ids.includes("seat:" + seat.id), "缺席位 " + seat.id);
  assert.deepEqual(withSeats.handoffs, [], "席位不是派生关系，不能画总线");

  const without = buildView({ sessionId: "s1", sessionTitle: "主", subagents: [], fleet: [], board: [] });
  assert.equal(without.agents.length, 1);
});

test("真实子 Agent 同名进场即接管席位卡（不重复显示）", () => {
  const seat = TEAM_SEATS[0]!;
  const view = buildView({
    sessionId: "s1",
    sessionTitle: "主",
    subagents: [
      {
        id: "real",
        name: seat.name,
        parentSessionId: "s1",
        status: "running",
        startedAt: 5,
        endedAt: null,
        turns: 1,
        toolCalls: [],
        verification: null,
      } as never,
    ],
    fleet: [],
    board: [],
    team: true,
  });
  const named = view.agents.filter((agent) => agent.name.toLowerCase() === seat.name.toLowerCase());
  assert.equal(named.length, 1);
  assert.equal(named[0].id, "real");
});

test("席位不制造事实：计数只认真实子 Agent", () => {
  const view = buildView({ sessionId: "s1", sessionTitle: "主", subagents: [], fleet: [], board: [], team: true });
  assert.equal(view.counts.total, 0);
  assert.equal(view.agents.filter((agent) => agent.seat === "subagent" && agent.id.startsWith("seat:")).length, TEAM_SEATS.length);
});
