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
