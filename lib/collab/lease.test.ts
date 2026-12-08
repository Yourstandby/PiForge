import assert from "node:assert/strict";
import test from "node:test";
import type { BoardEntry, BoardLease } from "../../contract/domains/board.ts";
import {
  claimTtl,
  describeConflicts,
  foldLeases,
  isLeaseLive,
  leaseConflicts,
  readLease,
} from "./lease.ts";

const NOW = 1_700_000_000_000;
const MIN = 60_000;

function claim(
  seq: number,
  holderId: string,
  files: string[],
  opts: { state?: BoardLease["state"]; expiresAt?: number } = {},
): BoardEntry {
  const lease: BoardLease = {
    files,
    holderId,
    holderName: holderId.toUpperCase(),
    acquiredSeq: seq,
    acquiredAt: NOW - MIN,
    expiresAt: opts.expiresAt ?? NOW + 10 * MIN,
    state: opts.state ?? "held",
  };
  return {
    seq,
    at: NOW - MIN,
    author: { id: holderId, name: holderId, role: "subagent" },
    kind: "claim",
    text: "claim " + files.join(","),
    lease,
  };
}

test("无记录时占用表为空", () => {
  const fold = foldLeases([], NOW);
  assert.equal(fold.held.size, 0);
  assert.equal(fold.stalled.size, 0);
});

test("非 claim 记录带的 lease 不参与折叠", () => {
  const entry = { ...claim(1, "a", ["lib/x.ts"]), kind: "note" as const };
  assert.equal(foldLeases([entry], NOW).held.size, 0);
});

test("held 租约占用文件，别人拿到冲突", () => {
  const fold = foldLeases([claim(1, "a", ["lib/x.ts"])], NOW);
  const conflicts = leaseConflicts(fold, ["lib/x.ts"], "b");
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0]!.holderId, "a");
  assert.equal(conflicts[0]!.stalled, false);
});

test("同一持有人重复认领不算冲突", () => {
  const fold = foldLeases([claim(1, "a", ["lib/x.ts"])], NOW);
  assert.deepEqual(leaseConflicts(fold, ["lib/x.ts"], "a"), []);
});

test("release 记录清空占用（只追加，不改原记录）", () => {
  const entries = [claim(1, "a", ["lib/x.ts"]), claim(2, "a", ["lib/x.ts"], { state: "released" })];
  const fold = foldLeases(entries, NOW);
  assert.equal(fold.held.size, 0);
  assert.deepEqual(leaseConflicts(fold, ["lib/x.ts"], "b"), []);
});

test("过期不释放而是转 stalled，仍然拦人", () => {
  const entries = [claim(1, "a", ["lib/x.ts"], { expiresAt: NOW - MIN })];
  const fold = foldLeases(entries, NOW);
  assert.equal(fold.held.size, 0);
  assert.equal(fold.stalled.size, 1);
  const conflicts = leaseConflicts(fold, ["lib/x.ts"], "b");
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0]!.stalled, true);
});

test("同一持有人续租：过期后再认领能复活，不产生 stalled 残留", () => {
  const entries = [
    claim(1, "a", ["lib/x.ts"], { expiresAt: NOW - MIN }),
    claim(2, "a", ["lib/x.ts"], { expiresAt: NOW + 10 * MIN }),
  ];
  const fold = foldLeases(entries, NOW);
  assert.equal(fold.stalled.size, 0);
  assert.equal(fold.held.size, 1);
});

test("换人认领覆盖前一条（后写的赢），顺序无关输入顺序", () => {
  const entries = [claim(2, "b", ["lib/x.ts"]), claim(1, "a", ["lib/x.ts"])];
  const fold = foldLeases(entries, NOW);
  assert.equal(fold.held.get("lib/x.ts")!.holderId, "b");
});

test("路径归一化：./ 前缀与反斜杠视为同一个文件", () => {
  const fold = foldLeases([claim(1, "a", ["./lib\\x.ts"])], NOW);
  assert.equal(leaseConflicts(fold, ["lib/x.ts"], "b").length, 1);
});

test("前缀相同但不是同一文件不算冲突", () => {
  const fold = foldLeases([claim(1, "a", ["lib/x.ts"])], NOW);
  assert.deepEqual(leaseConflicts(fold, ["lib/x.ts.bak"], "b"), []);
});

test("readLease 形状不对一律当没有", () => {
  assert.equal(readLease(null), undefined);
  assert.equal(readLease({ files: [] }), undefined);
  assert.equal(readLease({ files: ["a"], holderId: "  " }), undefined);
  const lease = readLease({ files: ["a"], holderId: "a", state: "wat" });
  assert.equal(lease!.state, "held");
});

test("claimTtl 夹到区间，非法值落缺省", () => {
  assert.equal(claimTtl(undefined, MIN, 10 * MIN, 5 * MIN), 5 * MIN);
  assert.equal(claimTtl(-1, MIN, 10 * MIN, 5 * MIN), 5 * MIN);
  assert.equal(claimTtl(1, MIN, 10 * MIN, 5 * MIN), MIN);
  assert.equal(claimTtl(60 * MIN, MIN, 10 * MIN, 5 * MIN), 10 * MIN);
});

test("isLeaseLive 同时看状态与过期", () => {
  const fold = foldLeases([claim(1, "a", ["a"])], NOW);
  const lease = fold.held.get("a")!;
  assert.equal(isLeaseLive(lease, NOW), true);
  assert.equal(isLeaseLive(lease, NOW + 60 * MIN), false);
  assert.equal(isLeaseLive({ ...lease, state: "released" }, NOW), false);
});

test("冲突文案能直接读", () => {
  const fold = foldLeases([claim(1, "a", ["lib/x.ts"])], NOW);
  const text = describeConflicts(leaseConflicts(fold, ["lib/x.ts"], "b"), NOW);
  assert.match(text, /lib\/x\.ts ← A（剩余 10 分钟）/);
});
