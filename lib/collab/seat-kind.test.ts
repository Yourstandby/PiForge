/**
 * 席位身份：常驻 / 临时 / 外部必须分得开。
 *
 * 踩过的坑：板头「5 个席位，1 个在跑」把 4 张从未启动的内置空位与真实招募混成
 * 一个数，读起来像有 5 个东西在忙。身份要构建时定死，不能每个 UI 各猜一次
 * （id 前缀、placeholder、seat 三个字段各猜法还都不一样）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { agentKindOf, seatKindCounts, type CollabAgent } from "./model.ts";

const agent = (patch: Partial<CollabAgent>): CollabAgent =>
  ({ id: "x", name: "x", seat: "subagent", parentId: "session:s", ...patch }) as CollabAgent;

test("显式 kind 优先：构建时定死，界面不再推断", () => {
  assert.equal(agentKindOf(agent({ kind: "seat", placeholder: true })), "seat");
  assert.equal(agentKindOf(agent({ kind: "resident", resident: true })), "resident");
  assert.equal(agentKindOf(agent({ kind: "temp" })), "temp");
  assert.equal(agentKindOf(agent({ kind: "fleet", seat: "fleet" })), "fleet");
  assert.equal(agentKindOf(agent({ kind: "parent", seat: "parent", parentId: null })), "parent");
});

test("老数据没有 kind 时按已有字段回退，不能一律算成临时", () => {
  assert.equal(agentKindOf(agent({ placeholder: true })), "seat");
  assert.equal(agentKindOf(agent({ seat: "fleet" })), "fleet");
  assert.equal(agentKindOf(agent({ resident: true })), "resident", "常驻子 Agent 不能被当成一次性");
  assert.equal(agentKindOf(agent({ seat: "parent", parentId: null })), "parent");
  assert.equal(agentKindOf(agent({})), "temp");
});

test("点数分开：占位席位不再冒充在跑的 Agent", () => {
  const counts = seatKindCounts([
    agent({ kind: "parent", seat: "parent", parentId: null }),
    agent({ kind: "seat", placeholder: true }),
    agent({ kind: "seat", placeholder: true }),
    agent({ kind: "resident" }),
    agent({ kind: "temp" }),
    agent({ kind: "temp" }),
    agent({ kind: "fleet", seat: "fleet" }),
  ]);
  assert.deepEqual(counts, { parent: 1, seat: 2, resident: 1, temp: 2, fleet: 1 });
  assert.equal(counts.seat + counts.resident, 3, "常驻席 = 内置空位 + 常驻 Agent");
});
