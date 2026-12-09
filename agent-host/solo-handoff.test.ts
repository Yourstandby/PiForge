import test from "node:test";
import assert from "node:assert/strict";
import { buildSoloHandoff, type SoloDiff } from "./solo-handoff.ts";

const DIFF: SoloDiff = {
  sha: "abc1234",
  files: ["lib/a.ts", "lib/b.ts"],
  insertions: 12,
  deletions: 3,
  verify: { command: "node scripts/verify.mjs --fast", exitCode: 0, durationMs: 4200 },
};

test("三段齐全才收：机械段可复核，自述段标明未验证", () => {
  const handoff = buildSoloHandoff(DIFF, { files: ["lib/a.ts"], unresolved: ["旧接口没删"], summary: "修了解析" });
  assert.equal(handoff.ok, true);
  if (!handoff.ok) return;
  assert.equal(handoff.ref, "solo:abc1234");
  assert.equal(handoff.summary, "修了解析");
  assert.match(handoff.text, /机械段/);
  assert.match(handoff.text, /自述段（执行者写，未经验证）/);
  assert.match(handoff.text, /退出码 0/);
  assert.match(handoff.text, /旧接口没删/);
  assert.equal(handoff.redVerify, false);
});

test("缺 verify 记录就不收：执行者说的绿不算证据", () => {
  const handoff = buildSoloHandoff({ ...DIFF, verify: undefined }, {});
  assert.equal(handoff.ok, false);
  if (handoff.ok) return;
  assert.equal(handoff.reason, "missing-verify");
});

test("verify 红着默认拒收，人显式承认才回灌", () => {
  const red: SoloDiff = { ...DIFF, verify: { command: "npm test", exitCode: 1, durationMs: 900 } };
  const rejected = buildSoloHandoff(red, {});
  assert.equal(rejected.ok, false);
  if (rejected.ok) return;
  assert.equal(rejected.reason, "failed-verify");

  const accepted = buildSoloHandoff(red, {}, { allowRedVerify: true });
  assert.equal(accepted.ok, true);
  if (!accepted.ok) return;
  assert.equal(accepted.redVerify, true);
  assert.match(accepted.text, /红色（人已承认）/);
});

test("自述越界就拒：说的是 A，改的是 B", () => {
  const handoff = buildSoloHandoff(DIFF, { files: ["lib/a.ts", "lib/zzz.ts"] });
  assert.equal(handoff.ok, false);
  if (handoff.ok) return;
  assert.equal(handoff.reason, "scope-mismatch");
  assert.match(handoff.detail, /lib\/zzz.ts/);
});

test("什么都没改就不该回灌", () => {
  const handoff = buildSoloHandoff({ ...DIFF, files: [] }, {});
  assert.equal(handoff.ok, false);
  if (handoff.ok) return;
  assert.equal(handoff.reason, "missing-mine");
});

test("摘要长度受黑板上限约束", () => {
  const handoff = buildSoloHandoff(DIFF, { summary: "一" .repeat(80) }, { summaryMaxChars: 40 });
  assert.equal(handoff.ok, true);
  if (!handoff.ok) return;
  assert.equal(handoff.summary.length, 40);
});
