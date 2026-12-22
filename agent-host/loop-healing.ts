/** 自愈退避（ormica HealingPolicy 的思路）：重试前按指数退避等一会儿，别把同一堵墙连撞三次。 */
export interface HealingPolicy {
  baseDelayMs: number;
  factor: number;
  maxDelayMs: number;
}

export function resilientHealingPolicy(): HealingPolicy {
  return { baseDelayMs: 200, factor: 2, maxDelayMs: 5_000 };
}

/\*\* attempt 从 1 开始（第 1 次重试 = attempt 1）。 */
export function backoffMs(attempt: number, policy: HealingPolicy): number {
  const n = Math.max(1, Math.trunc(attempt));
  return Math.min(policy.maxDelayMs, Math.round(policy.baseDelayMs * Math.pow(policy.factor, n - 1)));
}
