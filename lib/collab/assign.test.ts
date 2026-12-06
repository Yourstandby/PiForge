import assert from "node:assert/strict";
import test from "node:test";
import type { BoardEntry } from "@contract/domains/board";
import { parseSeatAssignment } from "./assign.ts";

const entry = (over: Partial<BoardEntry>): BoardEntry => ({
  seq: 1,
  at: 1_700_000_000_000,
  author: { id: "main", name: "main", role: "parent" },
  kind: "task",
  text: "",
  ...over,
});

test("assign:<seat> ref 把记录派给对应席位", () => {
  const parsed = parseSeatAssignment(entry({ text: "把 sync 拆成批量写入", refs: ["assign:coder"] }));
  assert.deepEqual(parsed, { seatId: "coder", text: "把 sync 拆成批量写入" });
});

test("@mention 也走同一条路（用户手写同样生效）", () => {
  const parsed = parseSeatAssignment(entry({ text: "@QA 跑一遍回归", refs: [] }));
  assert.deepEqual(parsed, { seatId: "qa", text: "跑一遍回归" });
});

test("未知席位 / 普通记录不派活", () => {
  assert.equal(parseSeatAssignment(entry({ text: "随便写点", refs: ["assign:designer"] })), null);
  assert.equal(parseSeatAssignment(entry({ text: "@someone 你好", refs: [] })), null);
  assert.equal(parseSeatAssignment(entry({ text: "普通记录", refs: ["src/a.ts"] })), null);
});

test("席位名称大小写不敏感", () => {
  assert.deepEqual(parseSeatAssignment(entry({ text: "发布灰度", refs: ["assign:OPS"] })), {
    seatId: "ops",
    text: "发布灰度",
  });
});
