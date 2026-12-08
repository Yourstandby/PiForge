import test from "node:test";
import assert from "node:assert/strict";
import type { CollabStreamItem } from "./model.ts";
import { formatToolDuration, groupActivity } from "./model.ts";

/**
 * 协作栏「每轮只出两端」的分组守卫。
 *
 * 背景：一个跑一小时的 Agent 会产几百条工具行，左栏于是变成滚动条地狱 ——
 * 人找不到主 Agent 的结论，也看不出"这一轮到底干了什么"。现在一段连续活动收成
 * 一组，点开才看完整来回；跨轮的必须断开，否则点开一组会翻到上一轮去。
 */

function tool(overrides: Partial<CollabStreamItem> & { id: string; at: number }): CollabStreamItem {
  return {
    kind: "tool",
    authorId: "a1",
    authorName: "UI",
    role: "subagent",
    text: "bash",
    tone: "ok",
    ...overrides,
  };
}

test("同一作者连续的工具行收成一组", () => {
  const blocks = groupActivity([
    tool({ id: "t1", at: 1_000 }),
    tool({ id: "t2", at: 2_000 }),
    tool({ id: "t3", at: 3_000 }),
  ]);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0]!.type, "tools");
  assert.equal(blocks[0]!.type === "tools" ? blocks[0]!.group.items.length : 0, 3);
});

test("换作者就断开：两个 Agent 的活不能并成一个面板", () => {
  const blocks = groupActivity([
    tool({ id: "t1", at: 1_000 }),
    tool({ id: "t2", at: 2_000, authorId: "a2", authorName: "Coder" }),
  ]);
  assert.equal(blocks.length, 2);
});

test("超过间隔上限就断开：跨轮不能收进同一组", () => {
  const blocks = groupActivity([
    tool({ id: "t1", at: 1_000 }),
    tool({ id: "t2", at: 1_000 + 6 * 60_000 }),
  ]);
  assert.equal(blocks.length, 2);
});

test("正文行不参与分组，且会切断前后的工具组", () => {
  const board: CollabStreamItem = {
    id: "board:1",
    at: 1_500,
    kind: "board",
    authorId: "a1",
    authorName: "UI",
    role: "subagent",
    text: "做完了",
    tone: "ok",
  };
  const blocks = groupActivity([tool({ id: "t1", at: 1_000 }), board, tool({ id: "t2", at: 2_000 })]);
  assert.deepEqual(blocks.map((block) => block.type), ["tools", "item", "tools"]);
});

test("单条工具行也成组（渲染层据此统一给出耗时与失败数）", () => {
  const blocks = groupActivity([tool({ id: "t1", at: 1_000 })]);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0]!.type, "tools");
});

/**
 * 折起来那一行（以及展开后的逐条行）写耗时的守卫。
 *
 * 两处共用 formatToolDuration，因为分开写会分叉出「0s」和「0.4 s」两个版本 ——
 * 这不是排版洁癖：一串 400ms 的调用显示成「0s」，读起来像这一轮什么都没干。
 */
test("耗时写法：<1s 出毫秒，≥1s 出一位小数秒，没跑过的不出", () => {
  assert.equal(formatToolDuration(400), "400 ms");
  assert.equal(formatToolDuration(999), "999 ms");
  assert.equal(formatToolDuration(1_000), "1.0 s");
  assert.equal(formatToolDuration(65_400), "65.4 s");
  assert.equal(formatToolDuration(0), undefined);
  assert.equal(formatToolDuration(-1), undefined);
  assert.equal(formatToolDuration(undefined), undefined);
});
