import assert from "node:assert/strict";
import test from "node:test";
import type { BoardEntry } from "@contract/domains/board";
import { parseSeatAssignment, recoverAssignFromText } from "./assign.ts";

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

test("旧记录：从散文中回收派活明细（>=2 行且席位已知）", () => {
  const text = [
    "结论：按文件集拆给三个席位。",
    "- Coder：批量写入改成分片提交（files: sync/batchWrite.ts, sync/drain.ts）",
    "- QA：补 512 并发边界用例",
    "- Ops：灰度脚本 dry-run",
  ].join("\n");
  const rows = recoverAssignFromText(text);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[0], {
    seat: "Coder",
    task: "批量写入改成分片提交",
    files: ["sync/batchWrite.ts", "sync/drain.ts"],
  });
  assert.deepEqual(rows[1], { seat: "QA", task: "补 512 并发边界用例" });
});

test("旧记录：单行 / 未知席位 / 代码块内不回收", () => {
  assert.deepEqual(recoverAssignFromText("结论：先别放开闸门。"), []);
  assert.deepEqual(recoverAssignFromText("Designer：画一版新的卡片\nCoder：照着实现"), []);
  const fenced = ["\`\`\`", "Coder：改 A", "QA：跑 B", "\`\`\`"].join("\n");
  assert.deepEqual(recoverAssignFromText(fenced), []);
});

test("席位名称大小写不敏感", () => {
  assert.deepEqual(parseSeatAssignment(entry({ text: "发布灰度", refs: ["assign:OPS"] })), {
    seatId: "ops",
    text: "发布灰度",
  });
});
