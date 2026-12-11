import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

/* 结构护栏：左栏流水只画「需要人看一眼」的行。
 *
 * 依据（人的原话）：「这个不要，就做成清清爽爽的感觉」——圈住的是工具摘要行
 * 与「思考过程」卡（展开后又是同一段结论）。这条测试防止它们被顺手加回来。 */
const src = readFileSync("components/collab/CollabStream.tsx", "utf8");

test("左栏流水：成功的工具行与思考卡不进流", () => {
  assert.ok(
    src.includes('!item.thought && (item.kind !== "tool" || item.tone === "fail")'),
    "过滤条件被改了：思考卡与成功工具行必须留在右栏，不进左栏流水",
  );
  /* 过滤搬进了 buildRuns（回合段重构）：quiet 在分组内部就算好，渲染只吃过滤结果。 */
  assert.ok(src.includes("groupActivity(quiet)"), "渲染必须用过滤后的 quiet，而不是 group.items");
  assert.ok(!src.includes("groupActivity(group.items)"), "又把原始 items 画回来了");
  assert.ok(src.includes("if (blocks.length === 0) continue;"), "只有工具的消息要整条消失，不留空壳");
});
