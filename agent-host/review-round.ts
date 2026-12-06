/**
 * 评审轮 —— 把「验收绿了」和「活干对了」分开。
 *
 * 现状只有一道闸：命令绿 = verified。于是「能跑但没填需求」的活会一路通过。
 * cowork-forge 的做法是 actor→critic 交替重做，但那是同进程内的 LoopAgent；
 * 这里落到跨进程 worker 上，等价物只有两条：**评审不消耗 attempt**，
 * 以及**打回意见必须落账本**（否则下一轮 worker 不知道该改什么）。
 *
 * 为什么轮次要有上限：critic 也会错。无限打回等于把决定权交给一个没有判据的模型。
 * 到顶就升级给人，而不是继续烧 token。
 */

/** critic 最多打回几轮。到顶一律升级：宁可问人，不可空转。 */
export const MAX_REVIEW_ROUNDS = 2;

export type ReviewVerdict =
  | { verdict: "pass" }
  | { verdict: "revise"; issues: string[] }
  | { verdict: "reject"; reason: string };

export type ReviewOutcome =
  | { action: "verify" }
  | { action: "revise"; feedback: string }
  | { action: "escalate"; reason: string };

/** 评审意见翻成一段可派活的文字。空意见 = 没有可行动信息 = 不该打回。 */
export function renderReviewFeedback(issues: readonly string[]): string {
  const cleaned = issues.map((issue) => issue.trim()).filter(Boolean);
  if (cleaned.length === 0) return "";
  return ["评审认为还没做完，必须解决这些点：", ...cleaned.map((issue, index) => index + 1 + ". " + issue)].join("\n");
}

/**
 * 评审结果 → 下一步。
 *
 * 三条原则：
 *   1. pass 才放行；revise 但一条可执行意见都没有 = critic 没说清，按拒绝处理；
 *   2. 轮次用尽就升级，不再打回；
 *   3. reject 是硬结论（方向错了），直接升级，不浪费一轮重派。
 */
export function decideReviewOutcome(input: {
  verdict: ReviewVerdict;
  roundsUsed: number;
  maxRounds?: number;
}): ReviewOutcome {
  const maxRounds = Math.max(1, input.maxRounds ?? MAX_REVIEW_ROUNDS);
  if (input.verdict.verdict === "pass") return { action: "verify" };
  if (input.verdict.verdict === "reject") {
    return { action: "escalate", reason: "评审否决：" + input.verdict.reason.trim() };
  }
  const feedback = renderReviewFeedback(input.verdict.issues);
  if (!feedback) {
    return { action: "escalate", reason: "评审打回但没给出可执行意见（critic 没说清，不能空转）" };
  }
  if (input.roundsUsed >= maxRounds) {
    return { action: "escalate", reason: "评审已打回 " + input.roundsUsed + " 轮仍未通过：" + feedback };
  }
  return { action: "revise", feedback };
}
