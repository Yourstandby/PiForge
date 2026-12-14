/**
 * 撤回的目标计算。
 *
 * 钉死的三件事：父节点是落点、最深叶子是撤销落点、后代要数进提示里。
 * 数错后代 = 提示里的「已撤回 N 条」对不上屏上消失的内容。
 */
import test from "node:test";
import assert from "node:assert/strict";
import type { SessionBranchNode } from "@contract/domains/sessions";
import { leafChain, planRetract, retractMovedLeaf } from "./session-retract.ts";

function node(
  id: string,
  parentId: string | null,
  leafId?: string,
  kind: SessionBranchNode["kind"] = id.startsWith("u") ? "user" : "assistant",
): SessionBranchNode {
  return {
    id,
    parentId,
    timestamp: "2026-01-01T00:00:00.000Z",
    kind,
    label: id,
    childCount: 0,
    leafId: leafId ?? id,
  };
}

test("撤回用户消息：leaf 落到它的父节点，撤销落点是这条分支的最深叶子", () => {
  const nodes = [
    node("u1", null, "a2"),
    node("a1", "u1", "a2"),
    node("u2", "a1", "a2"),
    node("a2", "u2"),
  ];
  const plan = planRetract(nodes, "u2");
  assert.ok(plan);
  assert.equal(plan.leafId, "a1");
  assert.equal(plan.restoreLeafId, "a2");
  // u2 + a2：被撤的那条和它的回复
  assert.equal(plan.removed, 2);
  assert.equal(plan.turns, 1);
});

test("撤回第一条消息：父节点为 null = 回到会话开头", () => {
  const nodes = [node("u1", null, "a1"), node("a1", "u1")];
  const plan = planRetract(nodes, "u1");
  assert.ok(plan);
  assert.equal(plan.leafId, null);
  assert.equal(plan.restoreLeafId, "a1");
  assert.equal(plan.removed, 2);
});

test("工具结果等后代一起数进去，兄弟分支不算", () => {
  const nodes = [
    node("u1", null, "t1"),
    node("a1", "u1", "t1"),
    node("sibling", "u1", "sibling"),
    node("t1", "a1"),
  ];
  const plan = planRetract(nodes, "a1");
  assert.ok(plan);
  assert.equal(plan.removed, 2, "a1 + t1；sibling 是另一条分支，不该算");
  assert.equal(plan.leafId, "u1");
  assert.equal(plan.turns, 1, "撤 assistant 时至少算 1 轮");
});

test("条目不存在（本地乐观气泡）时不给计划", () => {
  assert.equal(planRetract([node("u1", null)], "local-1"), null);
  assert.equal(planRetract([node("u1", null)], ""), null);
});

test("工具循环里多条记录只算一轮", () => {
  const nodes = [
    node("u1", null, "a3"),
    node("a1", "u1", "a3"),
    node("r1", "a1", "a3"),
    node("a2", "r1", "a3"),
    node("r2", "a2", "a3"),
    node("a3", "r2"),
  ];
  const plan = planRetract(nodes, "u1");
  assert.ok(plan);
  assert.equal(plan.removed, 6);
  assert.equal(plan.turns, 1);
});

test("leafChain 沿 parentId 往上走，遇环或缺失即停", () => {
  const nodes = [node("u1", null), node("a1", "u1"), node("a2", "a1")];
  assert.deepEqual(leafChain(nodes, "a2"), ["a2", "a1", "u1"]);
  assert.deepEqual(leafChain(nodes, null), []);
  assert.deepEqual(leafChain(nodes, "ghost"), ["ghost"]);
  assert.deepEqual(leafChain([node("x", "y"), node("y", "x")], "x"), ["x", "y"]);
});

test("leaf 已经在目标位置时，视为没动", () => {
  const plan = { leafId: "a1", restoreLeafId: "a2", removed: 2, turns: 1 };
  assert.equal(retractMovedLeaf(plan, "a2"), true);
  assert.equal(retractMovedLeaf(plan, "a1"), false);
});
