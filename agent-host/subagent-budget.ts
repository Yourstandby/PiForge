/**
 * 子 Agent 的上下文预算：分档 + 会话总预算。
 *
 * 为什么不再用一个全局常量：24k 的硬阈值下，一个 800 行源文件（≈10k tokens）
 * 读进来几轮就见底，子 Agent 只能反复重读 —— 看起来像「模型不聪明」。
 *
 * 三档来源，优先级从高到低：
 *   1. 派活方显式给的 token 数（最可靠：主 Agent 知道这活要读多少）
 *   2. 环境变量 PIFORGE_SUBAGENT_CONTEXT_TOKENS（本机全局覆盖）
 *   3. 按计划自动估：steps × 4k + files × 8k，×1.5 再留 8k 输出余量
 *
 * 无论哪一档，最后都要落进两个闸门：
 *   - 单个子 Agent 不超过模型窗口的 80%（超了必然被压缩，等于没给）
 *   - 会话级总额（默认窗口 × 2）没花完，否则后面的子 Agent 只能吃剩饭
 */
import { CONTEXT_BREAKER_TOKENS } from "./agent-guards.ts";

export type TaskTier = "probe" | "normal" | "heavy" | "sweep";

/** 每档占模型窗口的比例。normal = 25%（用户定的默认档）。 */
export const TIER_WINDOW_RATIO: Record<TaskTier, number> = {
  probe: 0.06,
  normal: 0.25,
  heavy: 0.5,
  sweep: 0.8,
};

/** 每档的轮数上限：只放大窗口不放大轮数，128k 也会在第 12 轮断掉。 */
export const TIER_MAX_TURNS: Record<TaskTier, number> = {
  probe: 6,
  normal: 12,
  heavy: 20,
  sweep: 30,
};

/** 未观测到模型窗口时的兜底（大多数编码模型的窗口量级）。 */
export const DEFAULT_MODEL_WINDOW = 200_000;
/** 单个子 Agent 的硬顶：窗口再大也不给到压缩线以上。 */
export const WINDOW_CEILING_RATIO = 0.8;
/** 会话总预算 = 模型窗口 × 该倍数。 */
export const SESSION_CAP_RATIO = 2;
/** 低于这个数派出去也没法干活，直接拒（把原因回给主 Agent）。 */
export const MIN_USABLE_TOKENS = 16_000;
/** 兜底下限：再小的档也至少给到这个数（与旧熔断默认对齐）。 */
export const FLOOR_TOKENS = CONTEXT_BREAKER_TOKENS;

export interface TaskPlanShape {
  /** 计划里的步骤数（plan 工具写下来的条数）。 */
  steps?: number;
  /** 这次要碰的文件数（显式声明优先，说不清就别传）。 */
  files?: number;
  /** 任务形态：普通实现 / 审查大 diff / 仓库级扫描。 */
  kind?: "impl" | "diff" | "sweep";
}

export function resolveTier(plan?: TaskPlanShape | null): TaskTier {
  if (plan?.kind === "sweep") return "sweep";
  const files = plan?.files ?? 0;
  const steps = plan?.steps ?? 0;
  if (plan?.kind === "diff" || files >= 8 || steps >= 5) return "heavy";
  if (files >= 3 || steps >= 2) return "normal";
  /* 完全没给计划信息时按 normal（12 轮）兜底，不猜「小任务」：
     猜小会把本来能跑完的活提前掐死，那是比多花钱更糟的失败。 */
  /* 只给了 kind（例如 taskKind:"impl"）却没给数字 —— 不能据此判「小任务」。
     旧逻辑会掉进 probe（6 轮），比什么都不传（normal 12 轮）更糟：多写一个参数
     反而少给一半轮数。没有数字一律 normal 兜底。 */
  if (files <= 0 && steps <= 0) return "normal";
  return files <= 2 && steps <= 1 ? "probe" : "normal";
}

/** 按计划估个原始 token 量：一步 ≈ 4k（读 + 改 + 工具结果），一个文件 ≈ 8k。 */
export function estimateTaskTokens(plan?: TaskPlanShape | null): number {
  const steps = Math.max(0, plan?.steps ?? 0);
  const files = Math.max(0, plan?.files ?? 0);
  return steps * 4_000 + files * 8_000;
}

const clampInt = (value: number, min: number, max: number) =>
  Math.max(min, Math.min(max, Math.round(value)));

export interface ResolveMaxTurnsInput {
  /** 派活方显式给的轮数（null = 明确不设上限，最高优先级）。 */
  explicit?: number | null;
  /** 计划形状：给了计划就按档位，没给才轮到环境变量。 */
  plan?: TaskPlanShape | null;
  /** 档位给出的默认轮数。 */
  tierDefault: number;
  /** PIFORGE_SUBAGENT_MAX_TURNS 解析出的值（null = 没配）。 */
  envTurns?: number | null;
}

/**
 * 轮数优先级：显式 > 档位（有计划时）> 环境变量 > 档位默认。
 *
 * 之前是 env 压过一切，结果是「本机配了一次 6 轮，所有大任务都被腰斩」；
 * 计划明明说 8 步，档位要给 20 轮，却被环境变量按住 —— 这属于配置越权。
 */
export function resolveSpawnMaxTurns(input: ResolveMaxTurnsInput): number | null {
  if (input.explicit !== undefined) return input.explicit;
  if (input.plan) return input.tierDefault;
  if (input.envTurns !== null && input.envTurns !== undefined) return input.envTurns;
  return input.tierDefault;
}

export interface BudgetLedgerSnapshot {
  cap: number;
  /** 已经烧掉的。 */
  spent: number;
  /** 已派出但还在跑的那部分额度：它已经在花，不能同时借给第二个人。 */
  reserved: number;
  /** 还能派出去的量（cap 减 spent 减 reserved，不为负）。 */
  remaining: number;
}

/**
 * 池子上限：一个会话最多能烧多少 token（模型窗口 × SESSION_CAP_RATIO）。
 *
 * 单独成函数是因为账本、派活降档、面板报数三处必须用同一个数 ——
 * 各算一遍就会出现「账本说还有余额，派活却被拒」。
 */
export const COLLAB_BUDGET_ENV = "PIFORGE_COLLAB_BUDGET_TOKENS";

/**
 * 协作场（一个主会话 + 它派出的所有席位）的 token 上限。
 * 显式配置（COLLAB_BUDGET_ENV）> 模型窗口 × SESSION_CAP_RATIO。
 */
export function poolCapFor(
  windowTokens?: number | null,
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env[COLLAB_BUDGET_ENV]?.trim();
  const explicit = raw ? Number(raw) : NaN;
  if (Number.isInteger(explicit) && explicit >= MIN_USABLE_TOKENS) return explicit;
  const window = windowTokens && windowTokens > 0 ? windowTokens : DEFAULT_MODEL_WINDOW;
  return Math.round(window * SESSION_CAP_RATIO);
}

/** 场预算软提醒线：占用到这条线就在回包里提示收尾，不阻断已在跑的活。 */
export const POOL_WARN_RATIO = 0.8;

/** 场预算占用比例（0–1）：已花 + 已预留都算占用，与账本 remaining 同一口径。 */
export function poolUsedRatio(snapshot: { cap: number; spent: number; reserved?: number }): number {
  if (!(snapshot.cap > 0)) return 0;
  return Math.min(1, (snapshot.spent + (snapshot.reserved ?? 0)) / snapshot.cap);
}

/**
 * 会话级预算账本。
 *
 * 为什么需要它：原来「本会话花了多少」是遍历内存里的 record 现算的 ——
 *   1. 两个子 Agent 同时派活时彼此看不见对方要吃多少，超卖；
 *   2. record 被回收（收尾淘汰）后那笔钱从账上消失，池子凭空回血；
 *   3. 预算按 Agent 均分，读 8 个文件的活和改一行的活拿一样多。
 *
 * 现在：派活先 reserve，每轮按实耗 settle，收尾 release 没用掉的部分。
 * 余额 = cap 减 spent 减 reserved 由账本一处给出；转让就是「预留退回池子」。
 */
export interface BudgetLedger {
  snapshot(): BudgetLedgerSnapshot;
  reserve(tokens: number): void;
  settle(tokens: number): void;
  release(tokens: number): void;
}

export function createBudgetLedger(capTokens: number): BudgetLedger {
  const cap = Math.max(0, Math.round(capTokens));
  let spent = 0;
  let reserved = 0;
  const free = () => Math.max(0, cap - spent - reserved);
  return {
    snapshot: () => ({ cap, spent, reserved, remaining: free() }),
    reserve(tokens) {
      /** 按余额夹紧：并发派活时两个人可能同时盯上同一笔余额，不夹就会超卖。 */
      reserved += Math.min(Math.max(0, Math.round(tokens)), free());
    },
    settle(tokens) {
      const amount = Math.max(0, Math.round(tokens));
      /* 实耗先吃掉自己的预留，超出部分才直接计入已花。 */
      const fromReserve = Math.min(amount, reserved);
      reserved -= fromReserve;
      spent += amount;
    },
    release(tokens) {
      reserved = Math.max(0, reserved - Math.max(0, Math.round(tokens)));
    },
  };
}

export interface ResolveBudgetInput {
  /** 派活方显式给的预算（最高优先级）。 */
  explicitTokens?: number | null;
  /** 计划形状：显式没给时用来估档。 */
  plan?: TaskPlanShape | null;
  /** 当前模型的上下文窗口；未知就按 DEFAULT_MODEL_WINDOW。 */
  windowTokens?: number | null;
  /** 本会话已经烧掉的 token（input + output 累计）。 */
  sessionSpentTokens?: number | null;
  /** 已派出、还在跑的那部分额度（见 createBudgetLedger）：不扣就会超卖。 */
  sessionReservedTokens?: number | null;
  /** 会话总预算覆盖（默认窗口 × 2）。 */
  sessionCapTokens?: number | null;
  env?: Record<string, string | undefined>;
}

export interface ResolvedBudget {
  tokens: number;
  maxTurns: number;
  tier: TaskTier;
  /** 给日志/面板看的：为什么是这个数。 */
  reason: string;
  /** 会话预算已经不够派活：调用方应当拒绝 spawn 并把 reason 回给主 Agent。 */
  exhausted: boolean;
}

const envTokens = (env?: Record<string, string | undefined>): number | null => {
  const raw = env?.PIFORGE_SUBAGENT_CONTEXT_TOKENS?.trim();
  if (!raw) return null;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 4_000 ? parsed : null;
};

export function resolveSubagentBudget(input: ResolveBudgetInput = {}): ResolvedBudget {
  const window = input.windowTokens && input.windowTokens > 0 ? input.windowTokens : DEFAULT_MODEL_WINDOW;
  const tier = resolveTier(input.plan);
  const ceiling = Math.round(window * WINDOW_CEILING_RATIO);
  const cap = input.sessionCapTokens ?? Math.round(window * SESSION_CAP_RATIO);
  const spent = Math.max(0, input.sessionSpentTokens ?? 0);
  const reserved = Math.max(0, input.sessionReservedTokens ?? 0);
  const remaining = Math.max(0, cap - spent - reserved);

  const tierBudget = Math.round(window * TIER_WINDOW_RATIO[tier]);
  const estimated = Math.round(estimateTaskTokens(input.plan) * 1.5) + 8_000;

  let want: number;
  let reason: string;
  const env = envTokens(input.env);
  if (input.explicitTokens && input.explicitTokens > 0) {
    want = input.explicitTokens;
    reason = "显式指定 " + input.explicitTokens;
  } else if (env) {
    want = env;
    reason = "环境变量 " + env;
  } else {
    // 档位 = 窗口 × 比例，直接给满（normal 恒等于 25%），估算只负责选档与告警：
    // 需求明显超过档位时说一句「建议升档」，而不是偷偷把预算缩小或放大。
    want = tierBudget;
    reason = tier + " 档：窗口 " + window + " × " + TIER_WINDOW_RATIO[tier] + " = " + tierBudget +
      (estimated > tierBudget ? "；估算需求 " + estimated + " 超档，考虑 heavy/sweep" : "");
  }

  if (remaining < MIN_USABLE_TOKENS) {
    return {
      tokens: 0,
      maxTurns: TIER_MAX_TURNS[tier],
      tier,
      reason: "会话预算已用尽（已花 " + spent + " + 预留 " + reserved + " / 上限 " + cap +
        "，" + Math.round(((spent + reserved) / Math.max(1, cap)) * 100) + "%），不再派活",
      exhausted: true,
    };
  }

  // 会话余额不够时按比例降：留一半给后面的子 Agent，避免第一个把总预算吃光。
  let tokens = Math.min(want, ceiling);
  if (tokens > remaining) {
    tokens = Math.max(Math.round(remaining * 0.5), FLOOR_TOKENS);
    reason += "；会话余额 " + remaining + "，降档";
  }
  // 末尾再夹一次：绝不超过窗口 80%，也绝不超过会话余额。
  const usable = Math.min(remaining, ceiling);
  tokens = clampInt(Math.min(tokens, usable), Math.min(FLOOR_TOKENS, usable), usable);

  return { tokens, maxTurns: TIER_MAX_TURNS[tier], tier, reason, exhausted: false };
}
