import assert from "node:assert/strict";
import test from "node:test";
import type { BoardEntry } from "../../contract/domains/board.ts";
import { triageSignals } from "./model.ts";

const author = { id: "coder", name: "Coder", role: "subagent" as const };
const NOW = 1_700_000_000_000;

function claim(seq: number, files: string[], expiresAt: number): BoardEntry {
  return {
    seq,
    at: NOW - 60_000,
    author,
    kind: "claim",
    text: "占文件",
    lease: {
      files,
      holderId: "coder",
      holderName: "Coder",
      acquiredSeq: seq,
      acquiredAt: NOW - 60_000,
      expiresAt,
      state: "held",
    },
  };
}

function artifact(seq: number, refs: string[]): BoardEntry {
  return { seq, at: NOW, author, kind: "artifact", text: "交付完成", refs };
}

test("干净的黑板没有信号（零信号时不渲染那一条）", () => {
  assert.deepEqual(triageSignals([], NOW), []);
  assert.deepEqual(triageSignals([artifact(1, ["task:a", "verify:0:npm test"])], NOW), []);
});

test("租约过期 → stalled 信号，带文件名与持有人", () => {
  const signals = triageSignals([claim(1, ["lib/x.ts", "lib/y.ts"], NOW - 1_000)], NOW);
  assert.equal(signals.length, 1);
  assert.equal(signals[0]!.code, "stalled");
  assert.equal(signals[0]!.count, 2);
  assert.match(signals[0]!.detail!, /lib\/x\.ts, lib\/y\.ts/);
  assert.match(signals[0]!.detail!, /Coder/);
});

test("仍在租约期内的占用不算信号", () => {
  assert.deepEqual(triageSignals([claim(1, ["lib/x.ts"], NOW + 60_000)], NOW), []);
});

test("交付了但没验 → unverified 信号", () => {
  const signals = triageSignals([artifact(1, ["task:a"])], NOW);
  assert.equal(signals.length, 1);
  assert.equal(signals[0]!.code, "unverified");
  assert.equal(signals[0]!.count, 1);
});

test("两类同时出现：各占一条，不互相吞掉", () => {
  const signals = triageSignals([claim(1, ["lib/x.ts"], NOW - 1_000), artifact(2, ["task:a"])], NOW);
  assert.deepEqual(signals.map((signal) => signal.code), ["stalled", "unverified"]);
});

test("文件名过多时截断成前三 + 余数", () => {
  const signals = triageSignals([claim(1, ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"], NOW - 1_000)], NOW);
  assert.match(signals[0]!.detail!, /\+2/);
});

test("未决提问：question 没有配套 answer 时进队列，答完就消失", () => {
  const open = triageSignals([
    { seq: 1, at: 1, author, kind: "question", text: "灰度比例定多少？", refs: [] },
  ], NOW);
  const signal = open.find((item) => item.code === "open-question");
  assert.equal(signal?.count, 1);
  assert.match(signal!.detail!, /灰度比例/);

  const answered = triageSignals([
    { seq: 1, at: 1, author, kind: "question", text: "灰度比例定多少？", refs: [] },
    { seq: 2, at: 2, author, kind: "answer", text: "10%", refs: [] },
  ], NOW);
  assert.equal(answered.find((item) => item.code === "open-question"), undefined);
});

/** 归模型层的原因：以前 TaskThread 用文本比对独立判一次，和这里可能给出两个答案。 */
test("两条提问只有一条答：剩一条进队列", () => {
  const signals = triageSignals([
    { seq: 1, at: 1, author, kind: "question", text: "q1", refs: [] },
    { seq: 2, at: 2, author, kind: "question", text: "q2", refs: [] },
    { seq: 3, at: 3, author, kind: "answer", text: "a1", refs: [] },
  ], NOW);
  assert.equal(signals.find((item) => item.code === "open-question")?.count, 1);
});

