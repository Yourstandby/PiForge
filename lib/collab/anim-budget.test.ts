/**
 * 动效预算：同一时刻只允许两个节点在循环动画里。
 *
 * 满屏呼吸等于没有重点：人第一眼就会放弃读这块板。热态由数据本身（lastActiveAt）
 * 判定，不额外开定时器；窗口外的节点一律静态 —— 关掉动画状态依旧可读。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { HOT_WINDOW_MS, animatedAgentIds, type CollabAgent } from "./model.ts";

const agent = (patch: Partial<CollabAgent>): CollabAgent =>
  ({ id: "x", name: "x", seat: "subagent", parentId: "session:s", state: "active", ...patch }) as CollabAgent;

const now = 100_000;

test("窗口内才算热：3 秒前的活动不播动画", () => {
  assert.deepEqual(animatedAgentIds([agent({ id: "a", lastActiveAt: now - 1_000 })], now), ["a"]);
  assert.deepEqual(animatedAgentIds([agent({ id: "b", lastActiveAt: now - HOT_WINDOW_MS - 1 })], now), []);
  assert.deepEqual(animatedAgentIds([agent({ id: "c", lastActiveAt: 0 })], now), [], "从没动过的不播");
});

test("预算生效：最多两个，按新到旧挑", () => {
  const ids = animatedAgentIds(
    [
      agent({ id: "old", lastActiveAt: now - 2_500 }),
      agent({ id: "newest", lastActiveAt: now - 100 }),
      agent({ id: "mid", lastActiveAt: now - 900 }),
    ],
    now,
  );
  assert.deepEqual(ids, ["newest", "mid"], "第三个让位：它仍靠颜色与角标表达状态");
  assert.deepEqual(animatedAgentIds([agent({ id: "x", lastActiveAt: now })], now, 0), [], "limit 0 = 全静态");
});

test("归档与空位不参与：它们没有「正在动」这回事", () => {
  assert.deepEqual(animatedAgentIds([agent({ id: "a", state: "archived", lastActiveAt: now })], now), []);
});

test("接线与退让都在：节点带 data-animate，关动效/减少动态时全部静止", () => {
  const board = readFileSync(join(process.cwd(), "components/collab/CollabBoard.tsx"), "utf8");
  assert.ok(board.includes("animatedAgentIds(view.agents, now)"), "热态由模型层算");
  assert.ok(board.includes('data-animate={animated ? "true" : "false"}'), "节点要带可样式化的标记");

  const css = readFileSync(join(process.cwd(), "app/collab-patches.css"), "utf8");
  for (const name of ["collab-ask-pulse", "collab-ask-flow", "collab-chip-in"]) {
    assert.ok(css.includes("@keyframes " + name), "缺少 " + name);
  }
  assert.ok(
    css.includes('.node[data-awaiting="true"][data-animate="true"] .node-dot'),
    "脉冲只在预算内播：这是动效预算唯一的执行点",
  );
  assert.ok(css.includes('[data-motion="off"]') && css.includes("prefers-reduced-motion"), "退让规则必须两条都在");
});
