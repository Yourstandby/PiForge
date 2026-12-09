/**
 * 协作面板的用量汇总：把散在流水里的思考卡用量收成「本场花了多少、谁花的、哪轮花的」。
 *
 * 事实来源只有一处：CollabStreamItem.thought 上的 tokens / cost
 * （由 model.ts 的 thoughtItem 从 SubagentThoughtView.usage 摊过来）。
 *
 * 三条硬规矩：
 *  1. **不估算**。没上报就是没上报（reported=false），绝不按单价折算 ——
 *     lib/live-usage.ts 里记着这一课：写死费率被当成账单，失真且伤人。
 *  2. **一轮只算一次**。同一 agent 同一 turn 可能落多条思考行（重试 / 续跑），
 *     取该轮**最后一条**的用量，不当成两次相加。
 *  3. **按币种分桶**。运行时只报 USD；CNY 是界面折算出来的展示币种，
 *     汇总里只保留 USD 原值，折算交给渲染层（和 UsageStrip 同一套口径）。
 */

import type { CollabAgent, CollabStreamItem } from "./model";

export interface UsageAmount {
  /** 上报过的 token 总数（input + cacheRead + output）。 */
  tokens: number;
  /** 上报过的费用（USD）。 */
  costUsd: number;
  /** 计入了多少条「有上报」的记录：0 表示这一格没有可信数字。 */
  samples: number;
  /**
   * 是否可信：样本量为 0 时为 false。界面据此显示「未上报」而不是 $0.00 ——
   * 0 和「不知道」在账单上完全是两回事。
   */
  reported: boolean;
}

export interface UsageTurn {
  /** 席位 id（「第几轮」在不同席位之间是各自独立的编号）。 */
  agentId: string;
  agentName: string;
  turn: number;
  tokens: number;
  costUsd: number;
  /** 该轮最后一条思考的时间：明细表按它倒序，最近的贵轮先看见。 */
  at: number;
  /** 有没有上报：false 时 tokens/costUsd 都是 0，界面要标「未上报」。 */
  reported: boolean;
}

export interface UsageSummary {
  total: UsageAmount;
  /** 席位 id → 该席位累计。 */
  bySeat: Record<string, UsageAmount>;
  /** 逐轮明细：按 at 倒序（最近在前）。 */
  turns: UsageTurn[];
}

const EMPTY: UsageAmount = { tokens: 0, costUsd: 0, samples: 0, reported: false };

function add(target: UsageAmount, tokens: number, costUsd: number): void {
  target.tokens += tokens;
  target.costUsd += costUsd;
  target.samples += 1;
  target.reported = true;
}

/**
 * 从流水与席位表算出汇总。
 *
 * agents 只用来给席位补名字（流里的 authorName 可能在席位改名后过期），
 * 缺失就回落到流里的名字，再缺失就显示原始 id。
 */
export function aggregateUsage(
  stream: readonly CollabStreamItem[],
  agents: readonly CollabAgent[] = [],
): UsageSummary {
  const names: Record<string, string> = {};
  for (const agent of agents) {
    if (!agent.placeholder) names[agent.id] = agent.name;
  }

  /* agentId → turn → 该轮最后一条。Map 保序，但渲染前会再按 at 排序。 */
  const perTurn = new Map<string, Map<number, UsageTurn>>();
  for (const item of stream) {
    const thought = item.thought;
    if (!thought) continue;
    const turn = typeof thought.turn === "number" ? thought.turn : 0;
    const hasTokens = typeof thought.tokens === "number" && Number.isFinite(thought.tokens);
    const hasCost = typeof thought.cost === "number" && Number.isFinite(thought.cost);
    /* 两者都没有 = 这条思考没带用量，直接跳过，别凭空造一行 0。 */
    if (!hasTokens && !hasCost) continue;

    const byTurn = perTurn.get(item.authorId) ?? new Map<number, UsageTurn>();
    perTurn.set(item.authorId, byTurn);
    const previous = byTurn.get(turn);
    /* 同一轮取「最后一条」：重试/续跑的用量是替代关系，不是累加。 */
    if (previous && previous.at > item.at) continue;
    byTurn.set(turn, {
      agentId: item.authorId,
      agentName: names[item.authorId] ?? item.authorName,
      turn,
      tokens: hasTokens ? Math.max(0, thought.tokens as number) : 0,
      costUsd: hasCost ? Math.max(0, thought.cost as number) : 0,
      at: item.at,
      reported: true,
    });
  }

  const total: UsageAmount = { ...EMPTY };
  const bySeat: Record<string, UsageAmount> = {};
  const turns: UsageTurn[] = [];
  for (const [agentId, byTurn] of perTurn) {
    const seat: UsageAmount = { ...EMPTY };
    for (const turn of byTurn.values()) {
      add(seat, turn.tokens, turn.costUsd);
      add(total, turn.tokens, turn.costUsd);
      turns.push(turn);
    }
    bySeat[agentId] = seat;
  }

  turns.sort((left, right) => right.at - left.at || right.turn - left.turn);
  return { total, bySeat, turns };
}

/** 席位名快照：抽屉/明细里要显示人读的名字，缺 name 时退回 id。 */
export function seatName(summary: UsageSummary, agents: readonly CollabAgent[], agentId: string): string {
  return agents.find((agent) => agent.id === agentId)?.name ?? agentId;
}
