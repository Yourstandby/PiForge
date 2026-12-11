import assert from "node:assert/strict";
import test from "node:test";
import type { BoardEntry } from "../../contract/domains/board.ts";
import {
  describeEvidence,
  entryEvidence,
  evidenceStats,
  isDelivery,
  isVerified,
  unverifiedArtifacts,
  verifyTone,
} from "./evidence.ts";

const author = { id: "a", name: "Coder", role: "subagent" as const };

function entry(seq: number, kind: BoardEntry["kind"], refs: string[], text = "x"): BoardEntry {
  return { seq, at: seq, author, kind, text, refs };
}

test("没有锚点 = 没有证据", () => {
  assert.deepEqual(entryEvidence({ refs: [] }), { commits: [], verifies: [] });
  assert.deepEqual(entryEvidence({}), { commits: [], verifies: [] });
  assert.equal(verifyTone({ refs: [] }), "none");
  assert.equal(isVerified({ refs: [] }), false);
});

test("commit 锚点只认 7–40 位十六进制", () => {
  assert.deepEqual(entryEvidence({ refs: ["commit:ea506b9"] }).commits, ["ea506b9"]);
  assert.deepEqual(entryEvidence({ refs: ["commit:abc"] }).commits, []);
  assert.deepEqual(entryEvidence({ refs: ["commit:zzzzzzz"] }).commits, []);
});

test("verify 锚点带退出码，命令里可以有冒号", () => {
  const { verifies } = entryEvidence({ refs: ["verify:0:npm test -- --grep a:b"] });
  assert.deepEqual(verifies, [{ command: "npm test -- --grep a:b", exitCode: 0 }]);
});

test("只有 commit 不算验过——改了但没人证明它是对的", () => {
  assert.equal(verifyTone({ refs: ["commit:ea506b9"] }), "none");
  assert.equal(isVerified({ refs: ["commit:ea506b9"] }), false);
});

test("有失败就判 fail，即使后来又跑通了", () => {
  assert.equal(verifyTone({ refs: ["verify:1:npm test", "verify:0:npm test"] }), "fail");
  assert.equal(verifyTone({ refs: ["verify:0:npm test"] }), "ok");
});

test("收口记录没验过就进未验证清单；声明阶段不算", () => {
  const entries = [
    entry(1, "task", ["task:cli"]),
    entry(2, "artifact", ["task:cli"]),
    entry(3, "artifact", ["task:docs", "verify:0:npm test"]),
    entry(4, "artifact", ["verify:0:npm test"]),
  ];
  const bad = unverifiedArtifacts(entries);
  assert.deepEqual(bad.map((item) => item.seq), [2]);
});

test("统计区分「没验」与「验失败」", () => {
  const entries = [
    entry(1, "artifact", ["task:a"]),
    entry(2, "artifact", ["task:b", "verify:0:npm test", "commit:ea506b9"]),
    entry(3, "artifact", ["task:c", "verify:2:npm test"]),
  ];
  assert.deepEqual(evidenceStats(entries), { delivered: 3, verified: 1, failed: 1, committed: 1 });
});

test("摘要一行读完", () => {
  assert.equal(describeEvidence({ refs: ["commit:ea506b9abcdef", "verify:0:npm test"] }), "commit ea506b9 · verify ok×1");
  assert.equal(describeEvidence({ refs: ["verify:1:npm test", "verify:3:tsc"] }), "verify fail×2");
  assert.equal(describeEvidence({ refs: [] }), "");
});

test("交付判据看证据不看 kind：带 commit/verify 的汇报也是交付物", () => {
  /*
   * 准入检查的「黑板上有交付物」原来只数 kind=artifact，而面板输入框里没有这个类型按钮 ——
   * 实测里 4 条带 commit/verify 的汇报全是 note，于是 deliver 永远是 0，人只能自己去点放行。
   */
  assert.equal(isDelivery({ refs: ["commit:3d39704"] }), true);
  assert.equal(isDelivery({ refs: ["verify:0:node --test lib/x.test.ts"] }), true);
  assert.equal(isDelivery({ refs: ["verify:1:pnpm test"] }), false, "失败的校验不算交付证据");
  assert.equal(isDelivery({ refs: ["path/to/file.ts"] }), false);
  assert.equal(isDelivery({ refs: undefined }), false);
});

