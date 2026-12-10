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

test("assign:seat:<id> 与 assign:<id> 等价：前缀不该决定派活成不成立", () => {
  /*
   * 真实事故：面板的派活正文教人写 assign:<coder|ui|qa|ops>，而宿主提示词与历史
   * 黑板大量写 assign:seat:coder —— 旧正则只认后者之外的那一种，于是这类记录
   * 谁也匹配不上，界面上看得见「已派给 UI」，实际一个席位都没拉起。
   */
  assert.deepEqual(
    parseSeatAssignment(entry({ text: "查一遍视觉问题", refs: ["assign:seat:ui"] })),
    { seatId: "ui", text: "查一遍视觉问题" },
  );
  assert.deepEqual(
    parseSeatAssignment(entry({ text: "查一遍视觉问题", refs: ["assign:seat:UI"] })),
    { seatId: "ui", text: "查一遍视觉问题" },
  );
  assert.deepEqual(
    parseSeatAssignment(entry({ text: "查一遍视觉问题", refs: ["assign:ui"] })),
    { seatId: "ui", text: "查一遍视觉问题" },
  );
  /* 未知席位仍然不派活，前缀不能把不认识的名字放进来。 */
  assert.equal(parseSeatAssignment(entry({ text: "x", refs: ["assign:seat:designer"] })), null);
});

test("席位名称大小写不敏感", () => {
  assert.deepEqual(parseSeatAssignment(entry({ text: "发布灰度", refs: ["assign:OPS"] })), {
    seatId: "ops",
    text: "发布灰度",
  });
});
