import test from "node:test";
import assert from "node:assert/strict";
import { closeSoloLane, laneFor, modeRef, resetLanesForTest, switchLane } from "./collab-lane.ts";

test("默认是 solo：普通会话不该被当成 Director 裁掉写工具", () => {
  resetLanesForTest();
  const state = laneFor("s0");
  assert.equal(state.mode, "solo");
  assert.equal(state.laneId, null);
});

test("打开协作：拿到协作状态，laneId 清空（主线就是泳道本身）", () => {
  resetLanesForTest();
  const result = switchLane({ sessionId: "s1", to: "collab", running: false, dirty: [], now: 7 });
  assert.equal(result.ok, true);
  assert.equal(result.state.mode, "collab");
  assert.equal(result.state.laneId, null);
  assert.equal(result.state.at, 7);
});

test("主线在跑时不许切：fork 会读到半个 .jsonl", () => {
  resetLanesForTest();
  const result = switchLane({ sessionId: "s2", to: "collab", running: true, dirty: [] });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "busy");
  assert.equal(result.state.mode, "solo");
});

test("主线在跑也能切回 solo：收回写工具不 fork，不能把人锁在协作泳道里", () => {
  resetLanesForTest();
  switchLane({ sessionId: "s2b", to: "collab", running: false, dirty: [] });
  const result = switchLane({ sessionId: "s2b", to: "solo", running: true, dirty: [], allowDirty: true });
  assert.equal(result.ok, true, "busy 只拦进协作方向；退出时主 Agent 常正在跑");
  assert.equal(result.state.mode, "solo");
});

test("有未提交改动就拒，并把文件清单交回给人", () => {
  resetLanesForTest();
  const result = switchLane({ sessionId: "s3", to: "collab", running: false, dirty: ["lib/a.ts", "components/x.tsx"] });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "dirty");
  assert.deepEqual(result.blockedBy, ["lib/a.ts", "components/x.tsx"]);
});

test("协作切回 solo：给一条 solo 泳道 id；人显式 stash 过可带脏切", () => {
  resetLanesForTest();
  switchLane({ sessionId: "s4", to: "collab", running: false, dirty: [] });
  const result = switchLane({ sessionId: "s4", to: "solo", running: false, dirty: [], allowDirty: true, now: 42 });
  assert.equal(result.ok, true);
  assert.equal(result.state.mode, "solo");
  assert.equal(result.state.laneId, "solo:s4:42");
  assert.deepEqual(closeSoloLane("s4", 99), { mode: "collab", laneId: null, at: 99 });
});

test("同一模式重复切是幂等的（不必先满足闸门）", () => {
  resetLanesForTest();
  const result = switchLane({ sessionId: "s5", to: "solo", running: true, dirty: ["x"] });
  assert.equal(result.ok, true);
  assert.equal(result.state.mode, "solo");
});

test("模式痕迹写进 ref：历史里能看出这段是谁干的", () => {
  assert.equal(modeRef("solo"), "mode:solo");
  assert.equal(modeRef("collab"), "mode:collab");
});
