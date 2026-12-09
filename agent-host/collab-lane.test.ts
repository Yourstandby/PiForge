import test from "node:test";
import assert from "node:assert/strict";
import { closeSoloLane, laneFor, modeRef, resetLanesForTest, switchLane } from "./collab-lane.ts";

test("默认在协作泳道：没切过就没有 solo 身份", () => {
  resetLanesForTest();
  const state = laneFor("s1");
  assert.equal(state.mode, "collab");
  assert.equal(state.laneId, null);
});

test("主线在跑时不许切：fork 会读到半个 .jsonl", () => {
  resetLanesForTest();
  const result = switchLane({ sessionId: "s2", to: "solo", running: true, dirty: [] });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "busy");
  assert.equal(result.state.mode, "collab");
});

test("有未提交改动就拒，并把文件清单交回给人", () => {
  resetLanesForTest();
  const result = switchLane({ sessionId: "s3", to: "solo", running: false, dirty: ["lib/a.ts", "components/x.tsx"] });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "dirty");
  assert.deepEqual(result.blockedBy, ["lib/a.ts", "components/x.tsx"]);
});

test("人显式 stash 过就放行，并给出 solo 泳道 id", () => {
  resetLanesForTest();
  const result = switchLane({ sessionId: "s4", to: "solo", running: false, dirty: [], allowDirty: true, now: 42 });
  assert.equal(result.ok, true);
  assert.equal(result.state.mode, "solo");
  assert.equal(result.state.laneId, "solo:s4:42");
  assert.deepEqual(closeSoloLane("s4", 99), { mode: "collab", laneId: null, at: 99 });
});

test("同一模式重复切是幂等的", () => {
  resetLanesForTest();
  laneFor("s5");
  const result = switchLane({ sessionId: "s5", to: "collab", running: true, dirty: ["x"] });
  assert.equal(result.ok, true);
  assert.equal(result.state.mode, "collab");
});

test("模式痕迹写进 ref：历史里能看出这段是谁干的", () => {
  assert.equal(modeRef("solo"), "mode:solo");
  assert.equal(modeRef("collab"), "mode:collab");
});
