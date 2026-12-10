import assert from "node:assert/strict";
import test from "node:test";
import type { BoardEntry } from "@contract/domains/board";
import { mentionRefs, parseSeatAssignment, recoverAssignFromText } from "./assign.ts";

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

test("输入框里 @ 到的人：席位写 assign:<seatId>，不是席位写 to:<agentId>", () => {
  /**
   * 面板的 mentions 带的是 **agent id**（可能是 uuid），名字才是人对席位的叫法。
   * 以前直接写 `assign:<agentId>`，下游 findSeat 认不出就静默跳过 —— 板上看着
   * 点过名，实际一个席位都没起来。这条用例钉住映射规则本身。
   */
  assert.deepEqual(mentionRefs([{ id: "6f1a2b3c-0000-4000-8000-000000000001", name: "UI" }]), [
    "assign:ui",
  ]);
  /* id 本身就是席位名（旧会话、手写记录）也要认。 */
  assert.deepEqual(mentionRefs([{ id: "qa", name: "QA" }]), ["assign:qa"]);
  /* 认不出席位 = 只是"给这个人看的"，不能伪装成派活。 */
  assert.deepEqual(mentionRefs([{ id: "agent-42", name: "小助手" }]), ["to:agent-42"]);
  /* 同一条里多个 @ 去重，且两种前缀可以混着来。 */
  assert.deepEqual(
    mentionRefs([
      { id: "agent-42", name: "UI" },
      { id: "ui", name: "UI" },
      { id: "spare-1", name: "备用" },
    ]),
    ["assign:ui", "to:spare-1"],
  );
  assert.equal(mentionRefs([]), undefined);
});

test("assign 里的 id 译成席位后，下游解析器认得出来（回归：handler 端断链）", () => {
  /* 端到端：人 @ 了 UI → refs 里是 assign:ui → 解析器给出 ui 席位。 */
  const refs = mentionRefs([{ id: "6f1a2b3c-0000-4000-8000-000000000001", name: "UI" }]);
  assert.deepEqual(parseSeatAssignment(entry({ text: "@UI 把状态角标加个字形", refs })), {
    seatId: "ui",
    text: "@UI 把状态角标加个字形",
  });
  /* to:<uuid> 不是派活；正文没点名言席名时不能凭空派活。 */
  assert.equal(parseSeatAssignment(entry({ text: "这条给人看的", refs: ["to:agent-42"] })), null);
});

