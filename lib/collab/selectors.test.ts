/**
 * 视图派生：这三张表原来是长在 CollabBoard 里的现算逻辑。
 *
 * 挪出来的原因不是"更好看"：同一个派生写两遍就会在两栏给出两个答案；
 * 返回新对象还会让 memo 的浅比较永远不相等（每张卡每次都重画）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { latestToolByAgent, nextByAgentOf, roleTextOf } from "./selectors.ts";
import type { CollabAgent, CollabHandoff, CollabStreamItem } from "./model.ts";

const tool = (authorId: string, text: string, at: number): CollabStreamItem =>
  ({ kind: "tool", authorId, text, at, id: authorId + at }) as unknown as CollabStreamItem;
const note = (authorId: string, at: number): CollabStreamItem =>
  ({ kind: "board", authorId, text: "x", at, id: "b" + at }) as unknown as CollabStreamItem;

test("最近一次工具调用：每人取最后一条，非工具条目不算", () => {
  const pulse = latestToolByAgent([
    tool("session:s", "read", 1),
    note("session:s", 2),
    tool("session:s", "edit", 3),
    tool("sub:1", "bash", 4),
  ]);
  assert.equal(pulse["session:s"]?.text, "edit", "后出现的覆盖先出现的");
  assert.equal(pulse["session:s"]?.at, 3);
  assert.equal(pulse["sub:1"]?.text, "bash");
  assert.equal(Object.keys(pulse).length, 2, "没有工具调用的作者不出现");
});

test("交接去向：解析不到目标的人不进来（不留空箭头）", () => {
  const byId = {
    "session:s": { id: "session:s", name: "Director" },
    "sub:1": { id: "sub:1", name: "Coder", inbound: "spec" },
  } as unknown as Record<string, CollabAgent>;
  const handoffs = [
    { from: "session:s", to: "sub:1" },
    { from: "sub:1", to: "sub:missing" },
  ] as CollabHandoff[];
  const next = nextByAgentOf(handoffs, byId);
  assert.deepEqual(next["session:s"], { name: "Coder", label: "spec" });
  assert.equal(next["sub:1"], undefined, "目标不存在时不写半截交接");
});

test("角色行：职责 > 主 Agent > 任务 > 状态文案", () => {
  const agent = (patch: Partial<CollabAgent>) => ({ seat: "subagent", task: "", ...patch }) as CollabAgent;
  assert.equal(roleTextOf(agent({ role: "实现", task: "t" }), "Idle"), "实现");
  assert.equal(roleTextOf(agent({ seat: "parent", task: "t" }), "Idle"), "主 Agent");
  assert.equal(roleTextOf(agent({ task: "写测试" }), "Idle"), "写测试");
  assert.equal(roleTextOf(agent({}), "Idle"), "Idle", "什么都没写就退回状态文案");
});

test("组件只是消费者：派生不再长在 CollabBoard 里", () => {
  const board = readFileSync(join(process.cwd(), "components/collab/CollabBoard.tsx"), "utf8");
  assert.ok(board.includes("latestToolByAgent(view.stream)"), "最近工具走 selectors");
  assert.ok(board.includes("nextByAgentOf(view.handoffs, view.byId)"), "交接去向走 selectors");
  assert.ok(board.includes("roleTextOf(agent, t(STATUS_KEY[agent.status]))"), "角色行走 selectors");
  assert.equal(
    board.includes("out[item.authorId] = { text: item.text, at: item.at };"),
    false,
    "组件里不该再留一份自己的汇总逻辑",
  );
});
