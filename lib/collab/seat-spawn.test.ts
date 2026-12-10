import assert from "node:assert/strict";
import test from "node:test";
import type { BoardEntry } from "../../contract/domains/board.ts";
import { DISPATCH_FAILED_REF, alreadyTried, pendingSeatSpawns, seatFailText } from "./seat-spawn.ts";

function entry(over: Partial<BoardEntry> = {}): BoardEntry {
  return {
    seq: 1,
    author: { id: "human", name: "我", role: "" },
    kind: "note",
    text: "随便写点",
    refs: [],
    ...over,
  } as BoardEntry;
}

function fail(seq: number, seatName: string, cause = "Fleet is full (limit 8)"): BoardEntry {
  return entry({ seq, text: seatFailText(seatName, cause), refs: [DISPATCH_FAILED_REF] });
}

test("派活按席位派：assign:ui 摘出席位 ui，正文原样交给任务书", () => {
  const out = pendingSeatSpawns([entry({ seq: 3, text: "查一遍视觉问题", refs: ["assign:ui"] })]);
  assert.deepEqual(out, [{ seatId: "ui", seq: 3, text: "查一遍视觉问题" }]);
});

test("同一席位多条派活只留最新一条（旧的被取代，不重复拉起）", () => {
  const out = pendingSeatSpawns([
    entry({ seq: 2, text: "第一版", refs: ["assign:ui"] }),
    entry({ seq: 4, text: "第二版", refs: ["assign:ui"] }),
    entry({ seq: 5, text: "第三版", refs: ["assign:ui"] }),
  ]);
  assert.deepEqual(out, [{ seatId: "ui", seq: 5, text: "第三版" }]);
});

test("已经有更晚的失败记录 → 这条派活不再重试（重挂载不刷屏）", () => {
  const board = [entry({ seq: 2, text: "查一遍视觉问题", refs: ["assign:ui"] }), fail(3, "UI")];
  assert.equal(alreadyTried(board, { seatId: "ui", seq: 2, text: "查一遍视觉问题" }), true);
  assert.deepEqual(pendingSeatSpawns(board), []);
});

test("失败记录早于派活 → 那是一次新尝试，照常拉起", () => {
  const board = [fail(1, "UI"), entry({ seq: 2, text: "再来一次", refs: ["assign:ui"] })];
  assert.deepEqual(pendingSeatSpawns(board), [{ seatId: "ui", seq: 2, text: "再来一次" }]);
});

test("别家的 dispatch:failed 不算这条派活的账：正文没点名这个席位就不算试过", () => {
  const board = [
    entry({ seq: 2, text: "查一遍视觉问题", refs: ["assign:ui"] }),
    entry({ seq: 3, text: "席位 Coder 拉起失败：no cwd", refs: [DISPATCH_FAILED_REF] }),
    entry({ seq: 4, text: "ui 又挂了", refs: [DISPATCH_FAILED_REF] }),
  ];
  assert.deepEqual(pendingSeatSpawns(board), [{ seatId: "ui", seq: 2, text: "查一遍视觉问题" }]);
});

test("普通记录、认不出的席位、@ 陌生人一律不派", () => {
  assert.deepEqual(pendingSeatSpawns([entry({ seq: 1, text: "普通记录", refs: ["src/a.ts"] })]), []);
  assert.deepEqual(pendingSeatSpawns([entry({ seq: 1, text: "x", refs: ["assign:designer"] })]), []);
  assert.deepEqual(pendingSeatSpawns([entry({ seq: 1, text: "@someone 你好" })]), []);
  assert.equal(alreadyTried([], { seatId: "designer", seq: 1, text: "x" }), true);
});
