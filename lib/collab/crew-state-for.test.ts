import test from "node:test";
import assert from "node:assert/strict";

import { crewStateFor, type CrewCurrentState } from "./crew-status.ts";

const WORKING: CrewCurrentState = { state: "working", text: "在改 UI", key: null, sinceLine: 3, settled: false, expired: false };

test("id 精确匹配优先", () => {
  const states = { "uuid-1": WORKING, coder: { ...WORKING, text: "名字命中的那条" } };
  assert.equal(crewStateFor(states, { id: "uuid-1", name: "Coder" })?.text, "在改 UI");
});

test("认不出 id 时按名字 slug 匹配（状态行文件常写名字）", () => {
  const states = { coder: WORKING };
  assert.equal(crewStateFor(states, { id: "uuid-9", name: "Coder" })?.state, "working");
  assert.equal(crewStateFor(states, { id: "uuid-9", name: "UI Seat" })?.text, undefined);
});

test("都匹配不上就返回 null：聚合日志不许挂到每一张卡上", () => {
  const states = { "*": { ...WORKING, text: "整条泳道的聚合行" } };
  assert.equal(crewStateFor(states, { id: "uuid-9", name: "Coder" }), null);
});
