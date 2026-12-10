import assert from "node:assert/strict";
import test from "node:test";
import type { BoardEntry } from "../../contract/domains/board.ts";
import { auditDelivery, isReviewed, outOfScopeChanges, reviewFindings, reviewers } from "./review.ts";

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

test("核对一次交付：越界优先于缺证据，且没有声明时不判越界", () => {
  /*
   * QA 的活的判据。两个来源合成一句结论：
   *  - 黑板上的证据（commit / verify）说「做过并且验过」；
   *  - 声明范围 vs 实际改动说「改的是不是他该改的」。
   * 越界比缺证据更严重：它动到了别人声明的地方（多席位共用一个 checkout 时最贵的事故）。
   */
  const delivered = (refs: string[]) => ({ refs });

  /* 证据齐、范围也齐 → 没问题。 */
  assert.equal(
    auditDelivery({
      entry: delivered(["commit:abc1234", "verify:0:pnpm test"]),
      declared: ["lib/collab/review.ts"],
      changed: ["./lib/collab/review.ts"],
    }).verdict,
    "",
  );

  /* 越界：实际改了声明之外的 2 个文件，结论点名它们（绝对路径归一化后比较）。 */
  const over = auditDelivery({
    entry: delivered(["commit:abc1234", "verify:0:pnpm test"]),
    declared: ["lib/collab/review.ts"],
    changed: ["lib/collab/review.ts", "lib/collab/model.ts", "components/collab/CollabBoard.tsx"],
  });
  assert.deepEqual(over.outOfScope, ["lib/collab/model.ts", "components/collab/CollabBoard.tsx"]);
  assert.match(over.verdict, /^越界 2 个文件：lib\/collab\/model\.ts, components/);

  /* 没证据：结论说缺校验证据，而不是空（空 = 可以放行）。 */
  assert.equal(
    auditDelivery({ entry: delivered(["commit:abc1234"]), declared: ["a.ts"], changed: ["a.ts"] }).verdict,
    "缺校验证据",
  );

  /* 没声明范围 = 未知，不是越界：只写了一句话的派活不该全部变红。 */
  const unknown = auditDelivery({
    entry: delivered(["commit:abc1234", "verify:0:pnpm test"]),
    changed: ["lib/collab/model.ts"],
  });
  assert.deepEqual(unknown.outOfScope, []);
  assert.equal(unknown.declared, undefined);
  assert.equal(unknown.verdict, "");

  /* 拿不到实际改动（没跑 git show）：不判越界，但仍能判证据。 */
  assert.deepEqual(
    auditDelivery({ entry: delivered(["commit:abc1234"]), declared: ["a.ts"] }).outOfScope,
    [],
  );
});

