import test from "node:test";
import assert from "node:assert/strict";

import { foldSettledTurns, isTurnFoldRow, isWorkingRow } from "./turn-fold.ts";
import type { T3TimelineRow } from "./adapter.ts";

/**
 * T3 的回合折叠：**一个回合一条**，落定后才收；收起时只留最后一条助手正文。
 * 这四条任何一条破了，观感就会退回"每个工具分组一行标题"的老样子。
 */
const user = (id: string, text = "做点事"): T3TimelineRow => ({
  kind: "user",
  id,
  text,
  images: [],
  messageIndex: 0,
});

const work = (
  id: string,
  durationMs?: number,
  status: "done" | "running" = "done",
  createdAt?: number,
): T3TimelineRow => ({
  kind: "work",
  id,
  ...(createdAt === undefined ? {} : { createdAt }),
  entries: [
    { id: `${id}:tool`, kind: "tool", label: "bash", status, ...(durationMs ? { durationMs } : {}) },
  ],
  messageIndex: 1,
});

const text = (id: string, body: string): T3TimelineRow => ({
  kind: "assistant",
  id,
  text: body,
  images: [],
  messageIndex: 1,
});

test("落定的回合收成一条 Worked for，只留最后一条正文", () => {
  const rows = foldSettledTurns([
    user("u1"),
    text("a1", "我先看看"),
    work("w1", 60_000),
    text("a2", "改完了"),
  ]);

  assert.equal(rows.length, 3, "= 用户消息 + 折叠行 + 最后正文");
  const fold = rows[1]!;
  assert.ok(isTurnFoldRow(fold));
  assert.equal(fold.label, "Worked for 1m 0s", "和 T3 的 formatDuration 一致");
  assert.deepEqual(
    fold.folded.map((row) => row.id),
    ["a1", "w1"],
    "中间叙述和工具都在折叠里",
  );
  assert.equal((rows[2] as { id: string }).id, "a2");
});

test("最后一回合在跑就不折叠，而是给一条 Working 状态行", () => {
  const single = foldSettledTurns([user("u1"), work("w1", 1_000, "running", 1_700), text("a1", "在跑")]);
  assert.equal(single.some(isTurnFoldRow), false);
  const working = single.find(isWorkingRow);
  assert.ok(working, "跑动中必须有 Working 行");
  assert.equal(working.createdAt, 1_700, "计时从回合开始算");

  // 历史被截断时，旧回合的工具结果经常缺失（看起来永远 running）——
  // 不能因为它们就放弃折叠整段历史。
  const older = foldSettledTurns([
    user("u1"),
    work("w0", 5_000, "running"),
    text("a0", "早先那轮"),
    user("u2"),
    work("w1", 1_000, "running"),
    text("a1", "在跑"),
  ]);
  const folds = older.filter(isTurnFoldRow);
  assert.equal(folds.length, 1);
  assert.equal(folds[0]!.label, "Worked for 5s");
});

test("整体还在流式时，最后一回合也不折", () => {
  const rows = foldSettledTurns([user("u1"), work("w1", 1_000), text("a1", "好了")], {
    agentRunning: true,
  });
  assert.equal(rows.some(isTurnFoldRow), false);
});

test("没有可折的过程就不生成折叠行", () => {
  const rows = foldSettledTurns([user("u1"), text("a1", "直接回答")]);
  assert.deepEqual(
    rows.map((row) => row.kind),
    ["user", "assistant"],
  );
});

test("两个回合各折各的", () => {
  const rows = foldSettledTurns([
    user("u1"),
    work("w1", 10_000),
    text("a1", "一"),
    user("u2"),
    work("w2", 20_000),
    text("a2", "二"),
  ]);
  const folds = rows.filter(isTurnFoldRow);
  assert.equal(folds.length, 2);
  assert.deepEqual(
    folds.map((fold) => fold.label),
    ["Worked for 10s", "Worked for 20s"],
  );
});

test("算不出时长时标题退回 Worked", () => {
  const rows = foldSettledTurns([user("u1"), work("w1"), text("a1", "好")]);
  const fold = rows.find(isTurnFoldRow);
  assert.ok(fold);
  assert.equal(fold.label, "Worked");
});
