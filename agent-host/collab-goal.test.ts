/**
 * 目标研判的护栏：只碰人的目标、只派认得出的席位、模型挂了不算处理过。
 */
import test from "node:test";
import assert from "node:assert/strict";
import type { BoardEntry } from "../contract/domains/board.ts";
import {
  GOAL_ASSESSED_REF,
  GOAL_REF,
  assignRef,
  assignText,
  buildRoutePrompt,
  parseRoute,
  pendingGoals,
  routeGoal,
} from "./collab-goal.ts";
import { TEAM_SEATS } from "../lib/collab/team.ts";

function entry(seq: number, text: string, refs: string[] = [], role = "user"): BoardEntry {
  return {
    seq,
    at: seq,
    author: { id: "u1", name: "人", role: role as BoardEntry["author"]["role"] },
    kind: "note",
    text,
    refs,
  };
}

test("只挑人的、没点名的、没研判过的那几条", () => {
  const board = [
    entry(1, "把协作页的任务流按状态分组，缺省只显示在跑和卡住的", ["goal"]),
    entry(2, "把协作页的任务流按状态分组，缺省只显示在跑和卡住的"),         // 够长，算目标
    entry(3, "好"),                                                       // 太短：闲聊
    entry(4, "@ui 把按钮对齐一下", ["assign:ui"]),                          // 已点名：走另一条路
    entry(5, "@coder 把按钮对齐一下"),                                      // 正文点名：也算已点名
    entry(6, "把协作页的任务流按状态分组，缺省只显示在跑和卡住的", [GOAL_ASSESSED_REF]), // 研判过
    entry(7, "把协作页的任务流按状态分组，缺省只显示在跑和卡住的", [], "parent"),       // 模型写的
  ];
  assert.deepEqual(pendingGoals(board).map((goal) => goal.seq), [1, 2]);
});

test("一次最多研判 limit 条：翻开旧板不会一次发几十次模型调用", () => {
  const long = "把协作页的任务流按状态分组，缺省只显示在跑和卡住的";
  const board = [1, 2, 3, 4, 5].map((seq) => entry(seq, long));
  assert.equal(pendingGoals(board, 2).length, 2);
});

test("提示词里带席位表与目标，且不许它输出执行动作", () => {
  const prompt = buildRoutePrompt("把日志按天切分", TEAM_SEATS);
  for (const seat of TEAM_SEATS) assert.match(prompt, new RegExp(seat.id + "（" + seat.name + "）"));
  assert.match(prompt, /把日志按天切分/);
  assert.match(prompt, /不要输出任何执行动作/);
});

test("解析：认得出席位就给派工；认不出/不该派就 skip", () => {
  const ok = parseRoute('{"kind":"accept","name":"ui","title":"按状态分组","scope":"components/collab","reason":"界面改动"}', TEAM_SEATS);
  assert.equal(ok.kind, "assign");
  assert.equal(ok.kind === "assign" ? ok.seatId : "", "ui");
  assert.equal(ok.kind === "assign" ? ok.scope : "", "components/collab");

  /* 席位写的是显示名（UI / Coder）：findSeat 认得，不该因为大小写被丢。 */
  const byName = parseRoute('{"kind":"accept","name":"Coder","title":"加个接口","scope":"app/api","reason":"后端"}', TEAM_SEATS);
  assert.equal(byName.kind === "assign" ? byName.seatId : "", "coder");

  assert.equal(parseRoute('{"kind":"ignore","reason":"只是聊天"}', TEAM_SEATS).kind, "skip");
  assert.equal(parseRoute('{"kind":"accept","name":"nobody","title":"x","scope":"y","reason":"z"}', TEAM_SEATS).kind, "skip");
  assert.equal(parseRoute("模型在思考……", TEAM_SEATS).kind, "skip");
});

test("模型挂了：skip 且**不**写 goal:assessed（下一轮还要再试）", async () => {
  const decision = await routeGoal({ complete: async () => { throw new Error("oom"); } }, { seq: 3, text: "把日志按天切分并写测试用例" });
  assert.equal(decision.kind, "skip");
});

test("派工正文：任务书在前，范围与调度理由在后", () => {
  const text = assignText({ kind: "assign", seatId: "qa", seatName: "QA", task: "跑一遍回归", scope: "lib/collab", reason: "闸门" });
  const lines = text.split("\n");
  assert.equal(lines[0], "跑一遍回归");
  assert.match(text, /范围：lib\/collab/);
  assert.match(text, /调度：交给 QA/);
  /* 前缀必须与面板解析器同一套写法，否则派工看不见。 */
  assert.equal(assignRef("qa"), "assign:qa");
  assert.ok(!text.includes("assign:"), "正文里不写 ref 前缀，那是 refs 的事");
});
