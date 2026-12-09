import test from "node:test";
import assert from "node:assert/strict";
import { RISK_SIGNALS, assessRisk, matchRiskGlob, needsSeatReview, reviewBriefing } from "./risk-tier.ts";

test("普通实现改动是低危：不该为一行改动欠一笔审稿债", () => {
  const risk = assessRisk(["lib/collab/dispatch.ts", "components/collab/TaskThread.tsx"]);
  assert.equal(risk.tier, "low");
  assert.deepEqual(risk.reasons, []);
});

test("三类机制信号各自命中，并说清为什么", () => {
  const contract = assessRisk(["contract/domains/board.ts"]);
  assert.equal(contract.tier, "high");
  assert.deepEqual(contract.reasons.map((reason) => reason.code), ["contract"]);
  assert.match(contract.reasons[0]!.note, /共享契约/);

  const release = assessRisk(["package.json", "scripts/verify.mjs"]);
  assert.deepEqual(release.reasons[0]!.files, ["package.json", "scripts/verify.mjs"]);

  const generated = assessRisk(["app/api/routes.generated.ts"]);
  assert.deepEqual(generated.reasons.map((reason) => reason.code), ["generated"]);
});

test("分级只决定补审，不决定能不能干：协作模式已有 writer≠reviewer", () => {
  assert.equal(needsSeatReview({ tier: "high", mode: "solo" }), true);
  assert.equal(needsSeatReview({ tier: "high", mode: "collab" }), false, "协作模式的席位产物不需要再审一遍");
  assert.equal(needsSeatReview({ tier: "low", mode: "solo" }), false);
});

test("补审任务书自含：谁、审什么、怎么交回", () => {
  const risk = assessRisk(["contract/domains/board.ts"]);
  const brief = reviewBriefing({ sha: "abc1234", assessment: risk });
  assert.match(brief, /QA/);
  assert.match(brief, /abc1234/);
  assert.match(brief, /contract/);
  assert.match(brief, /review:abc1234/);
  assert.match(brief, /不要自己改代码/);
});

test("glob 与 change-scope 同源：** 后接斜杠匹配零层目录", () => {
  assert.equal(matchRiskGlob("contract/domains/board.ts", "contract/**"), true);
  assert.equal(matchRiskGlob("app/api/x.generated.ts", "**/*.generated.ts"), true);
  assert.equal(matchRiskGlob("lib/a.ts", "scripts/**"), false);
});

test("清单不许退化成全员阻塞", () => {
  const globs = RISK_SIGNALS.flatMap((signal) => signal.globs);
  assert.ok(globs.length <= 15, "信号越多，硬性补审就越像全员阻塞");
  assert.equal(RISK_SIGNALS.every((signal) => signal.globs.length > 0), true);
});
