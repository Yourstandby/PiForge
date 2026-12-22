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
  /** 上报过的费用（USD 桶）。 */
  costUsd: number;
  /** 上报过的费用（CNY 桶，按 thought.costCurrency 分流）。 */
  costCny: number;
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
  /** 这条是不是主 Agent 自己那一轮：合计里要能分清「谁花的」。 */
  isParent: boolean;
  turn: number;
  tokens: number;
  costUsd: number;
  costCny: number;
  /** 该轮最后一条思考的时间：明细表按它倒序，最近的贵轮先看见。 */
  at: number;
  /** 有没有上报：false 时 tokens/costUsd 都是 0，界面要标「未上报」。 */
  reported: boolean;
}

export interface UsageSummary {
  /**
   * 本会话总共花了多少：**主 Agent + 全部席位**都在里面。
   *
   * 为什么必须单列一层：面板上的钱有两个口径，人问的也永远是两句不同的问法——
   * 「这一场总共多少」与「这个席位花了多少」。以前只有后者，主 Agent 那一轮
   * （它自己读板、拆活、写代码）的账没处放，于是合计看起来总是偏低。
   */
  total: UsageAmount;
  /** 主 Agent 自己那一份：从 SessionActivityView.thoughts 的 usage 聚合而来。 */
  parent: UsageAmount;
  /** 席位 id → 该席位累计（不含主 Agent：主 Agent 不在席位表里）。 */
  bySeat: Record<string, UsageAmount>;
  /** 逐轮明细：按 at 倒序（最近在前），主 Agent 与席位同表，靠 isParent 区分。 */
  turns: UsageTurn[];
  /** 这一场是否有过任何上报：false 时整条用量条不该出现。 */
  reported: boolean;
}

const EMPTY: UsageAmount = { tokens: 0, costUsd: 0, costCny: 0, samples: 0, reported: false };

function add(target: UsageAmount, tokens: number, costUsd: number, costCny: number): void {
  target.tokens += tokens;
  target.costUsd += costUsd;
  target.costCny += costCny;
  target.samples += 1;
  target.reported = true;
}

/** thought 里的费用按它声明的计价币种分流；缺省按 USD。 */
function splitThoughtCost(thought: { cost?: number; costCurrency?: "USD" | "CNY" }): {
  costUsd: number;
  costCny: number;
} {
  const hasCost = typeof thought.cost === "number" && Number.isFinite(thought.cost);
  if (!hasCost) return { costUsd: 0, costCny: 0 };
  const amount = Math.max(0, thought.cost as number);
  return thought.costCurrency === "CNY" ? { costUsd: 0, costCny: amount } : { costUsd: amount, costCny: 0 };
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
    const cost = splitThoughtCost(thought);
    byTurn.set(turn, {
      agentId: item.authorId,
      agentName: names[item.authorId] ?? item.authorName,
      /* 主 Agent 的 id 形如 session:<id>（见 model.ts 的 parentId），席位 id 不带这个前缀。 */
      isParent: item.authorId.startsWith("session:"),
      turn,
      tokens: hasTokens ? Math.max(0, thought.tokens as number) : 0,
      costUsd: cost.costUsd,
      costCny: cost.costCny,
      at: item.at,
      reported: true,
    });
  }

  /**
   * 三层口径一次算清：
   *   parent —— 主 Agent 自己那一份；
   *   bySeat —— 每个席位各自的；
   *   total  —— 本会话合计 = parent + 所有席位。
   *
   * 不能只加总 bySeat 再把主 Agent 塞进某个席位：那会让「这个席位花了多少」
   * 这件事在界面上失去意义（主 Agent 不是席位，也不该混在席位列表里）。
   */
  const total: UsageAmount = { ...EMPTY };
  const parent: UsageAmount = { ...EMPTY };
  const bySeat: Record<string, UsageAmount> = {};
  const turns: UsageTurn[] = [];
  for (const [agentId, byTurn] of perTurn) {
    const isParent = agentId.startsWith("session:");
    const seat: UsageAmount = { ...EMPTY };
    for (const turn of byTurn.values()) {
      add(seat, turn.tokens, turn.costUsd, turn.costCny);
      add(isParent ? parent : total, turn.tokens, turn.costUsd, turn.costCny);
      turns.push(turn);
    }
    /* 主 Agent 不进席位表：席位列表回答的是「哪几个人花了钱」。 */
    if (!isParent) bySeat[agentId] = seat;
  }
  /* 合计补上主 Agent 那一份。 */
  if (parent.reported) {
    total.tokens += parent.tokens;
    total.costUsd += parent.costUsd;
    total.costCny += parent.costCny;
    total.samples += parent.samples;
    total.reported = true;
  }

  turns.sort((left, right) => right.at - left.at || right.turn - left.turn);
  return { total, parent, bySeat, turns, reported: total.reported || turns.length > 0 };
}

/** 席位名快照：抽屉/明细里要显示人读的名字，缺 name 时退回 id。 */
export function seatName(summary: UsageSummary, agents: readonly CollabAgent[], agentId: string): string {
  return agents.find((agent) => agent.id === agentId)?.name ?? agentId;
}

/**
 * 一条消息（= 某个席位的一轮）的计量：工具次数 + tokens + 费用。
 *
 * 为什么按「轮」而不是按人：协作流水是时间轴，人读到某条回复时想知道的是
 * 「这一条花了多少」；按人汇总会引出「为什么这个人贵」却没有上下文，
 * 那种问题属于底部那条总账。
 */
export interface TurnMeter {
  /** 这一轮里跑过的工具次数（只数真正落定的，运行中的不算完成）。 */
  tools: number;
  tokens: number;
  costUsd: number;
  costCny: number;
  /** 有没有上报：没有就不该在界面上印 0 —— 「没上报」与「免费」是两件事。 */
  reported: boolean;
}

/**
 * 按 (席位, 轮次) 汇总计量。
 *
 * 键是 `agentId#turn`：轮次在不同席位之间各自独立编号，只用 turn 会把
 * Coder 的第 2 轮和 QA 的第 2 轮合成一笔。
 */
export function meterByTurn(stream: readonly CollabStreamItem[]): Record<string, TurnMeter> {
  const out: Record<string, TurnMeter> = {};
  for (const item of stream) {
    const turn = item.thought?.turn ?? item.turn;
    if (typeof turn !== "number") continue;
    const key = item.authorId + "#" + turn;
    const meter = (out[key] ??= { tools: 0, tokens: 0, costUsd: 0, costCny: 0, reported: false });
    /* 工具行才计数：思考行不是一次工具调用。运行中的也计 —— 人看的是「调了几次」，
       不是「完成了几个」，半路失败同样花了钱。 */
    if (item.kind === "tool" && !item.thought) meter.tools += 1;
    const thought = item.thought;
    if (!thought) continue;
    const hasTokens = typeof thought.tokens === "number" && Number.isFinite(thought.tokens);
    const hasCost = typeof thought.cost === "number" && Number.isFinite(thought.cost);
    if (!hasTokens && !hasCost) continue;
    if (hasTokens) meter.tokens += Math.max(0, thought.tokens as number);
    if (hasCost) {
      const cost = splitThoughtCost(thought);
      meter.costUsd += cost.costUsd;
      meter.costCny += cost.costCny;
    }
    meter.reported = true;
  }
  return out;
}

/**
 * 按「一段连续消息」聚合计量（不是按轮）。
 *
 * 为什么不能用 turn 当键：黑板镜像出来的记录（Director 那些回复）根本没有 turn，
 * 只有工具行与思考行才有。按 turn 分组时，段首那条 board 记录永远取不到计量，
 * 于是界面上「一条都不显示」—— 排查时看起来像布局问题，其实是键选错了。
 *
 * 现在的口径：同一位作者相邻的一段消息算一笔（与 groupStream 的分段一致），
 * 段内累加工具调用与 usage。缺 turn 的记录会被并进它所在的那一段，而不是被丢掉。
 */
export interface SegmentMeter {
  tools: number;
  tokens: number;
  costUsd: number;
  costCny: number;
  reported: boolean;
  /**
   * 数字来自会话日志而不是实时上报：段的时间窗与日志里的轮次求交得来的。
   * 面板据此加「≈」—— 不假装这是那一轮的原话回执，它只是同一时间窗里的账。
   */
  estimated?: boolean;
  /**
   * 缓存/实际的拆分：缓存 = 命中缓存的输入（折扣价），
   * 实际 = 全价输入 + 缓存写 + 输出。
   *
   * 两者都为 undefined 表示来源给不出拆分（老日志 / 思考行只有 tokens），
   * 界面据此退回只印总数 —— 不伪造，也不印「undefined」。
   * 两者是**展示用**的拆分：tokens 仍是权威总数，不受拆分影响。
   */
  cacheTokens?: number;
  realTokens?: number;
}

/** 日志里的一轮（与 agent-host/session-usage.ts 的 rounds 同形）。 */
export interface UsageRound {
  at: number;
  tokens: number;
  costUsd: number;
  /** CNY 桶：宿主日志里按人民币计价的轮次金额。 */
  costCny?: number;
  toolCalls: number;
  /** 命中缓存的输入 token（折扣价）。老日志没有就不拆。 */
  cacheTokens?: number;
  /** 全价的部分：input + cacheWrite + output。 */
  realTokens?: number;
}

/**
 * 用会话日志的逐轮用量补一段的账。
 *
 * 为什么需要：activity 只活在 Host 内存里，进程一重启（或会话收尾被回收），
 * 历史消息的 usage 就永久为空 —— 表现就是「这一页的计费怎么还是不显示」。
 * 日志里的 rounds 是持久的，缺的只是「哪一轮属于哪一段」，用时间窗对上：
 * 从本段第一条到下一段第一条（左闭右开）。
 *
 * 返回 null 表示窗口内没有轮次 —— 不造空对象，免得渲染出一个全 0 的「≈ 0」。
 */
export function meterFromRounds(
  rounds: readonly UsageRound[],
  from: number,
  to: number = Number.POSITIVE_INFINITY,
): SegmentMeter | null {
  let tools = 0;
  let tokens = 0;
  let costUsd = 0;
  let costCny = 0;
  let hit = 0;
  /* 只有命中的轮里真带了拆分才累加；全都没有就保持 undefined（老日志），界面退回只印总数。 */
  let cacheTokens: number | undefined;
  let realTokens: number | undefined;
  for (const round of rounds) {
    /* at=0 是解析不出时间戳的记录：宁可不认领，也不要错算到别人头上。 */
    if (!(round.at > 0) || round.at < from || round.at >= to) continue;
    hit += 1;
    tools += Math.max(0, round.toolCalls);
    tokens += Math.max(0, round.tokens);
    costUsd += Math.max(0, round.costUsd);
    costCny += Math.max(0, round.costCny ?? 0);
    if (typeof round.cacheTokens === "number" && Number.isFinite(round.cacheTokens)) {
      cacheTokens = (cacheTokens ?? 0) + Math.max(0, round.cacheTokens);
    }
    if (typeof round.realTokens === "number" && Number.isFinite(round.realTokens)) {
      realTokens = (realTokens ?? 0) + Math.max(0, round.realTokens);
    }
  }
  if (hit === 0) return null;
  const meter: SegmentMeter = {
    tools,
    tokens,
    costUsd,
    costCny,
    reported: tokens > 0 || costUsd > 0 || costCny > 0,
    estimated: true,
  };
  if (cacheTokens !== undefined) meter.cacheTokens = cacheTokens;
  if (realTokens !== undefined) meter.realTokens = realTokens;
  return meter;
}

/**
 * 给一串已经分好段的 item 算计量。
 *
 * 只累加工具行与带 usage 的思考行；board/recruit 记录本身不产生开销数字，
 * 但它们在同一段里，所以段仍然能显示这一段里其他行产生的账。
 */
export function meterForItems(items: readonly CollabStreamItem[]): SegmentMeter {
  const meter: SegmentMeter = { tools: 0, tokens: 0, costUsd: 0, costCny: 0, reported: false };
  for (const item of items) {
    if (item.kind === "tool" && !item.thought) meter.tools += 1;
    const thought = item.thought;
    if (!thought) continue;
    const hasTokens = typeof thought.tokens === "number" && Number.isFinite(thought.tokens);
    const hasCost = typeof thought.cost === "number" && Number.isFinite(thought.cost);
    if (!hasTokens && !hasCost) continue;
    if (hasTokens) meter.tokens += Math.max(0, thought.tokens as number);
    if (hasCost) {
      const cost = splitThoughtCost(thought);
      meter.costUsd += cost.costUsd;
      meter.costCny += cost.costCny;
    }
    meter.reported = true;
  }
  return meter;
}
