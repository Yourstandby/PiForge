import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { CollabStreamItem } from "./model.ts";
import {
  TURN_WINDOW_MS,
  groupAgentTurns,
  turnExpandedByDefault,
  turnHeadline,
} from "./agent-turns.ts";

/** 条目小工厂：默认是一条第 0 秒的 ok 工具调用。 */
function item(overrides: Partial<CollabStreamItem>): CollabStreamItem {
  return {
    id: "i0",
    at: 0,
    kind: "tool",
    authorId: "a",
    authorName: "Alice",
    role: "worker",
    text: "run",
    tone: "ok",
    ...overrides,
  };
}

test("同一 Agent 的三条（间隔 < 180s）合成一段", () => {
  const turns = groupAgentTurns([
    item({ id: "t1", at: 0 }),
    item({ id: "t2", at: 60_000 }),
    item({ id: "t3", at: 120_000 }),
  ]);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].toolCount, 3);
  assert.deepEqual(
    turns[0].items.map((entry) => entry.id),
    ["t1", "t2", "t3"],
  );
  assert.equal(turns[0].key, "a:t1");
  assert.equal(turns[0].at, 0);
});

test("同一 Agent 间隔 > 180s 断成两段", () => {
  const turns = groupAgentTurns([
    item({ id: "t1", at: 0 }),
    item({ id: "t2", at: TURN_WINDOW_MS + 1 }),
  ]);
  assert.equal(turns.length, 2);
  assert.deepEqual(
    turns.map((turn) => turn.toolCount),
    [1, 1],
  );
  assert.equal(turns[0].key, "a:t1");
  assert.equal(turns[1].key, "a:t2");
});

test("三个 Agent 交错 → 每人一段，每段只含同一个 authorId", () => {
  const turns = groupAgentTurns([
    item({ id: "a1", at: 0, authorId: "a", authorName: "Alice" }),
    item({ id: "b1", at: 1_000, authorId: "b", authorName: "Bob" }),
    item({ id: "a2", at: 2_000, authorId: "a", authorName: "Alice" }),
    item({ id: "b2", at: 3_000, authorId: "b", authorName: "Bob" }),
    item({ id: "a3", at: 4_000, authorId: "a", authorName: "Alice" }),
    item({ id: "b3", at: 5_000, authorId: "b", authorName: "Bob" }),
  ]);
  assert.equal(turns.length, 2);
  for (const turn of turns) {
    assert.equal(turn.items.length, 3);
    const authors = new Set(turn.items.map((entry) => entry.authorId));
    assert.equal(authors.size, 1);
    assert.equal([...authors][0], turn.authorId);
  }
  assert.deepEqual(
    turns.map((turn) => turn.items.map((entry) => entry.id)),
    [
      ["a1", "a2", "a3"],
      ["b1", "b2", "b3"],
    ],
  );
});

test("段与段按首条时间升序", () => {
  const turns = groupAgentTurns([
    item({ id: "late", at: 500_000, authorId: "z", authorName: "Zed" }),
    item({ id: "early", at: 1_000, authorId: "m", authorName: "Mia" }),
    item({ id: "mid", at: 200_000, authorId: "b", authorName: "Bob" }),
  ]);
  assert.deepEqual(
    turns.map((turn) => turn.at),
    [1_000, 200_000, 500_000],
  );
  assert.deepEqual(
    turns.map((turn) => turn.authorId),
    ["m", "b", "z"],
  );
});

test("board 条目被忽略，且不影响同一 Agent 前后两条的合并", () => {
  const turns = groupAgentTurns([
    item({ id: "t1", at: 1_000 }),
    item({ id: "b1", at: 2_000, kind: "board", boardKind: "task", text: "派活" }),
    item({ id: "t2", at: 3_000 }),
  ]);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].toolCount, 2);
  assert.ok(turns[0].items.every((entry) => entry.kind === "tool"));
  assert.deepEqual(
    turns[0].items.map((entry) => entry.id),
    ["t1", "t2"],
  );
});

test("durationMs 取段首到末条结束；单条无 durationMs 时 undefined", () => {
  const spanned = groupAgentTurns([
    item({ id: "t1", at: 1_000 }),
    item({ id: "t2", at: 2_500, durationMs: 500 }),
  ]);
  assert.equal(spanned.length, 1);
  assert.equal(spanned[0].durationMs, 2_000);

  const single = groupAgentTurns([item({ id: "solo", at: 7_000 })]);
  assert.equal(single.length, 1);
  assert.equal(single[0].durationMs, undefined);
});

test("turnHeadline 与 turnExpandedByDefault", () => {
  const plain = groupAgentTurns([item({ id: "t1", at: 0 })]);
  assert.equal(turnHeadline(plain[0]), "工具 ×1");
  assert.equal(turnExpandedByDefault(plain[0]), false);

  const mixed = groupAgentTurns([
    item({ id: "t1", at: 0 }),
    item({ id: "t2", at: 1_000, tone: "fail" }),
    item({ id: "t3", at: 1_400 }),
    item({ id: "t4", at: 1_400, tone: "fail" }),
  ]);
  assert.equal(mixed.length, 1);
  assert.equal(mixed[0].toolCount, 4);
  assert.equal(mixed[0].failed, 2);
  assert.equal(mixed[0].durationMs, 1_400);
  const headline = turnHeadline(mixed[0]);
  assert.ok(headline.startsWith("工具 ×4"), headline);
  assert.ok(headline.includes("2 失败"), headline);
  assert.ok(headline.includes("1.4 s"), headline);
  assert.equal(turnExpandedByDefault(mixed[0]), true);
});
