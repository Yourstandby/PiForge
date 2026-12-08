import assert from "node:assert/strict";
import test from "node:test";
import type { BoardEntry } from "../../contract/domains/board.ts";
import { buildView, evidenceByTask } from "./model.ts";

const author = { id: "coder", name: "Coder", role: "subagent" as const };
const other = { id: "qa", name: "QA", role: "subagent" as const };
const FIXED_NOW = 10_000;

function entry(seq: number, kind: BoardEntry["kind"], refs: string[], from = author): BoardEntry {
  return { seq, at: 1_000 + seq, author: from, kind, text: "交付", refs };
}

function streamOf(board: BoardEntry[]) {
  const view = buildView({
    now: FIXED_NOW,
    sessionId: "s1",
    sessionTitle: "重构鉴权",
    subagents: [],
    fleet: [],
    board,
  });
  return view;
}

function itemOf(board: BoardEntry[]) {
  const view = streamOf(board);
  return view.stream.find((item) => item.kind === "board");
}

test("普通 note 不挂交证徽标（噪声不是信息）", () => {
  assert.equal(itemOf([entry(1, "note", [])])?.evidence, undefined);
});

test("只有 commit 锚点：标未验", () => {
  const evidence = itemOf([entry(1, "artifact", ["task:cli", "commit:ea506b9"])])?.evidence;
  assert.equal(evidence?.tone, "none");
  assert.match(evidence!.label, /commit ea506b9/);
  assert.equal(evidence!.reviewed, false);
});

test("验过但没人复核：tone=ok，reviewed=false", () => {
  const evidence = itemOf([entry(1, "artifact", ["task:cli", "verify:0:npm test"])])?.evidence;
  assert.equal(evidence?.tone, "ok");
  assert.equal(evidence?.reviewed, false);
});

test("复核过：reviewed=true，且自己评自己不算", () => {
  const mine = itemOf([entry(1, "artifact", ["task:a", "verify:0:npm test", "review:coder"])])?.evidence;
  assert.equal(mine?.reviewed, false);
  const theirs = itemOf([entry(1, "artifact", ["task:a", "verify:0:npm test", "review:qa"])])?.evidence;
  assert.equal(theirs?.reviewed, true);
});

test("验失败优先显示失败", () => {
  const evidence = itemOf([entry(1, "artifact", ["task:a", "verify:1:npm test"])])?.evidence;
  assert.equal(evidence?.tone, "fail");
  assert.match(evidence!.label, /verify fail×1/);
});

test("只有复核没有校验：仍是 none，但 reviewed 为真（两件事分开报）", () => {
  const evidence = itemOf([entry(1, "artifact", ["task:a", "review:qa"])])?.evidence;
  assert.equal(evidence?.tone, "none");
  assert.equal(evidence?.reviewed, true);
});

test("gate 的 reviewed 条件：都复核过才 pass，且默认不进 blockedBy", () => {
  const all = streamOf([
    entry(1, "artifact", ["task:a", "verify:0:npm test", "review:qa"]),
    entry(2, "artifact", ["task:b", "verify:0:npm test", "review:qa"]),
  ]);
  assert.equal(all.gate.conditions.find((c) => c.id === "reviewed")?.pass, true);
  assert.equal(all.gate.conditions.find((c) => c.id === "reviewed")?.value, "2/2");

  const missing = streamOf([entry(1, "artifact", ["task:a", "verify:0:npm test"])]);
  assert.equal(missing.gate.conditions.find((c) => c.id === "reviewed")?.pass, false);
  assert.equal(missing.gate.conditions.find((c) => c.id === "reviewed")?.value, "0/1");
  assert.ok(!missing.gate.blockedBy.includes("reviewed"), "默认只报不卡");
});

test("没有收口记录时 reviewed 判 pass（空集不阻塞）", () => {
  const view = streamOf([entry(1, "note", [])]);
  assert.equal(view.gate.conditions.find((c) => c.id === "reviewed")?.pass, true);
});

test("evidenceByTask：交付 id 映射到交证，同一项重交取最后一次", () => {
  const entries: BoardEntry[] = [
    { seq: 1, at: 1, author, kind: "artifact", text: "a", refs: ["task:cli"] },
    { seq: 2, at: 2, author, kind: "artifact", text: "b", refs: ["task:cli", "verify:0:npm test"] },
    { seq: 3, at: 3, author, kind: "artifact", text: "c", refs: ["task:docs"] },
    { seq: 4, at: 4, author, kind: "note", text: "无锚点的备注", refs: [] },
  ];
  const map = evidenceByTask(entries);
  assert.equal(map.cli?.tone, "ok", "同一项交付重交过，人关心最新那次验没验过");
  /* 一条锚点都没有的收口（没验、没复核）不产生条目：挂一个空的「未验」只是在吵。 */
  assert.equal(map.docs, undefined);
  assert.equal(Object.keys(map).length, 1);
});


test("gate 放行：黑板上有 gate:released 就算放过，刷新不丢", () => {
  const before = buildView({ now: 1_000, sessionId: "s1", subagents: [], fleet: [], board: [] });
  assert.equal(before.gateReleased, false);

  const after = buildView({
    now: 1_000,
    sessionId: "s1",
    subagents: [],
    fleet: [],
    board: [{ seq: 1, at: 1, author, kind: "artifact", text: "放行", refs: ["gate:released"] }],
  });
  assert.equal(after.gateReleased, true);
  /* 用锚点而不是 answer：对话语义的 answer 不该被当成状态事实读取。 */
  const viaAnswer = buildView({
    now: 1_000,
    sessionId: "s1",
    subagents: [],
    fleet: [],
    board: [{ seq: 1, at: 1, author, kind: "answer", text: "放行", refs: [] }],
  });
  assert.equal(viaAnswer.gateReleased, false);
});

