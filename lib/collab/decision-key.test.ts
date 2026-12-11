import test from "node:test";
import assert from "node:assert/strict";
import {
  countOpenDecisions,
  decisionKeyRef,
  openDecisionKeys,
  parseDecisionKey,
  resolveDecisions,
} from "./decision-key.ts";
import type { BoardEntry } from "@contract/domains/board";

let seq = 0;
function entry(kind: BoardEntry["kind"], text: string, extra: Partial<BoardEntry> = {}): BoardEntry {
  seq += 1;
  return {
    seq,
    at: seq,
    kind,
    text,
    author: { id: "agent:coder", name: "Coder", role: "subagent" },
    ...extra,
  } as BoardEntry;
}

test("从正文抠 key；没有就是 null", () => {
  assert.equal(parseDecisionKey("要不要删这一列？[key=drop-column]"), "drop-column");
  assert.equal(parseDecisionKey("普通提问"), null);
  assert.equal(parseDecisionKey(undefined), null);
});

test("提问挂着就开着，answer 点名称关闭后不再算", () => {
  seq = 0;
  const question = entry("question", "选 A 还是 B？[key=pick-ab]");
  assert.equal(countOpenDecisions([question]), 1);

  const closed = entry("answer", "选 A", { refs: [decisionKeyRef("pick-ab")] });
  const state = resolveDecisions([question, closed]);
  assert.equal(state.open.length, 0);
  assert.deepEqual(state.resolvedKeys, [{ key: "pick-ab", seq: 2 }]);
  assert.equal(countOpenDecisions([question, closed]), 0);
});

test("answer 正文里写 key 也算关闭", () => {
  seq = 0;
  const question = entry("question", "要不要重写？[key=rewrite]");
  const answer = entry("answer", "不重写 [key=rewrite]");
  assert.equal(countOpenDecisions([question, answer]), 0);
});

test("note 不关闭决策：只有回答才抵回答", () => {
  seq = 0;
  const question = entry("question", "要不要重写？[key=rewrite]");
  const note = entry("note", "我先看看别的");
  assert.equal(countOpenDecisions([question, note]), 1);
});

test("人自己写一条就算答了：最近那条提问就此了结", () => {
  seq = 0;
  const question = entry("question", "要不要重写？");
  const human = entry("note", "重写吧", { author: { id: "user:me", name: "我", role: "user" } });
  assert.equal(countOpenDecisions([question, human]), 0);
});

test("多条提问按 seq 逐条关闭，关错人不算", () => {
  seq = 0;
  const a = entry("question", "第一件 [key=k1]");
  const b = entry("question", "第二件 [key=k2]");
  const answerK2 = entry("answer", "答第二件", { refs: [decisionKeyRef("k2")] });
  const state = resolveDecisions([a, b, answerK2]);
  assert.deepEqual(
    state.open.map((item) => item.key),
    ["k1"],
  );
  assert.deepEqual(openDecisionKeys([a, b, answerK2]), ["k1"]);
});
