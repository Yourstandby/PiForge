import test from "node:test";
import assert from "node:assert/strict";
import { decideReviewOutcome, renderReviewFeedback, MAX_REVIEW_ROUNDS } from "./review-round.ts";

test("评审通过才放行，不再看轮次", () => {
  assert.deepEqual(decideReviewOutcome({ verdict: { verdict: "pass" }, roundsUsed: MAX_REVIEW_ROUNDS }), {
    action: "verify",
  });
});

test("打回且有可执行意见 → revise，并把意见编号", () => {
  const outcome = decideReviewOutcome({
    verdict: { verdict: "revise", issues: ["  README 没写启动命令 ", ""] },
    roundsUsed: 0,
  });
  assert.equal(outcome.action, "revise");
  if (outcome.action !== "revise") return;
  assert.match(outcome.feedback, /1\. README 没写启动命令/);
});

test("打回但没意见 → 升级，不能空转", () => {
  const outcome = decideReviewOutcome({ verdict: { verdict: "revise", issues: ["  "] }, roundsUsed: 0 });
  assert.equal(outcome.action, "escalate");
});

test("轮次用尽 → 升级而不是继续打回", () => {
  const outcome = decideReviewOutcome({
    verdict: { verdict: "revise", issues: ["还不行"] },
    roundsUsed: MAX_REVIEW_ROUNDS,
  });
  assert.equal(outcome.action, "escalate");
  if (outcome.action !== "escalate") return;
  assert.match(outcome.reason, /打回 2 轮/);
});

test("reject 是硬结论，直接升级", () => {
  const outcome = decideReviewOutcome({ verdict: { verdict: "reject", reason: "方向错了" }, roundsUsed: 0 });
  assert.equal(outcome.action, "escalate");
});

test("意见成段时保持顺序", () => {
  assert.equal(renderReviewFeedback(["a", "b"]), "评审认为还没做完，必须解决这些点：\n1. a\n2. b");
});
