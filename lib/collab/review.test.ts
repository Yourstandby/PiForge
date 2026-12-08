import assert from "node:assert/strict";
import test from "node:test";
import type { BoardEntry } from "../../contract/domains/board.ts";
import { isReviewed, outOfScopeChanges, reviewFindings, reviewers } from "./review.ts";

const coder = { id: "coder", name: "Coder", role: "subagent" as const };

function entry(seq: number, kind: BoardEntry["kind"], refs: string[], author = coder): BoardEntry {
  return { seq, at: seq, author, kind, text: "x", refs };
}

test("review: 锚点解析出复核者", () => {
  assert.deepEqual(reviewers({ refs: ["review:qa", "task:a"] }), ["qa"]);
  assert.deepEqual(reviewers({ refs: [] }), []);
});

test("自己评自己不算复核", () => {
  assert.equal(isReviewed(entry(1, "artifact", ["review:coder"])), false);
  assert.equal(isReviewed(entry(1, "artifact", ["review:Coder"])), false);
  assert.equal(isReviewed(entry(1, "artifact", ["review:qa"])), true);
});

test("只统计收口记录，声明阶段与普通备注不进清单", () => {
  const findings = reviewFindings([
    entry(1, "task", ["task:a"]),
    entry(2, "artifact", ["task:a", "verify:0:npm test"]),
    entry(3, "artifact", ["task:b", "verify:0:npm test", "review:qa"]),
    entry(4, "artifact", ["verify:0:npm test"]),
  ]);
  assert.deepEqual(
    findings.map((item) => [item.seq, item.verified, item.reviewed]),
    [
      [2, true, false],
      [3, true, true],
    ],
  );
});

test("验过和被人看过分开报：两种情况提示不一样", () => {
  const [onlyVerified] = reviewFindings([entry(1, "artifact", ["task:a", "verify:0:npm test"])]);
  assert.equal(onlyVerified!.verified, true);
  assert.equal(onlyVerified!.reviewed, false);
  const [nothing] = reviewFindings([entry(2, "artifact", ["task:b"])]);
  assert.equal(nothing!.verified, false);
  assert.equal(nothing!.reviewed, false);
});

test("越界：改了声明范围外的文件", () => {
  assert.deepEqual(
    outOfScopeChanges(["lib/x.ts", "lib/other.ts"], ["lib/x.ts"]),
    ["lib/other.ts"],
  );
});

test("越界：路径归一化后比较", () => {
  assert.deepEqual(outOfScopeChanges(["./lib/x.ts"], ["lib\\x.ts"]), []);
});

test("范围未知不等于越界", () => {
  assert.deepEqual(outOfScopeChanges(["lib/x.ts"], undefined), []);
  assert.deepEqual(outOfScopeChanges(["lib/x.ts"], []), []);
});
