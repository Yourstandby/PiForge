/**
 * 派生配额：把"要不要批准"换成"有没有超限"。
 *
 * 设计取舍（见 docs/collab-routing-design.md 的推导）：审批之所以不可靠，是因为
 * 审批人（Director）看不到申请的第一手信息，只能看一段申请文本 —— 结果必然是橡皮图章。
 * 所以这里不做判断，只做三条硬上限：能不能派由数字决定，超了直接拒并给出人话原因。
 *
 * 三步走里的第二步：
 *   1. 硬裁（已完成）：席位拿不到派生工具，套娃从能力面就断了；
 *   2. 预授权（这里）：在硬上限内直接放行，越过任何一条才升级；
 *   3. 申请写黑板（下一步）：子 Agent 用 kind:task + refs 申请，配额在派发入口校验。
 */

/** 最多派生到第几层（主 Agent = 0，席位 = 1，席位再派 = 2 封顶）。 */
export const MAX_DELEGATION_DEPTH = 2;

/**
 * 每个 Agent 最多同时拥有几个下游。
 *
 * 主 Agent 给 4（与 spawn_agent 文档里"2–4 个并行"一致，紧了会让现有用法直接报错）；
 * 席位只给 1 —— 席位的活是"做完自己这块"，不是开分舵。
 */
export const MAX_CHILDREN_PER_AGENT = 4;
export const MAX_CHILDREN_PER_SEAT = 1;

/** 这个层级允许的并发下游数。 */
export function maxChildrenForDepth(depth: number): number {
  return depth <= 0 ? MAX_CHILDREN_PER_AGENT : MAX_CHILDREN_PER_SEAT;
}

/** 下游拿到的上下文预算不得超过申请者预算的这个比例。 */
export const DELEGATION_BUDGET_SHARE = 0.2;

export type CapacityRejectReason = "depth" | "fanout" | "budget";

export interface CapacityInput {
  /** 申请方所在层级：0 = 主 Agent，1 = 席位。 */
  depth: number;
  /** 申请方当前已有的下游数量。 */
  siblings: number;
  /** 申请给下游的上下文预算（拿不到就不判这一条）。 */
  requestedBudget?: number | undefined;
  /** 申请方自己的预算上限（拿不到就不判这一条）。 */
  parentBudget?: number | null | undefined;
}

export interface CapacityVerdict {
  ok: boolean;
  reason?: CapacityRejectReason;
  /** 人话原因：模型与人都要能照着这句改。 */
  detail?: string;
}

/** 纯函数：同样的数字永远同样的结论，方便单测钉住。 */
export function checkDelegationCapacity(input: CapacityInput): CapacityVerdict {
  if (input.depth + 1 > MAX_DELEGATION_DEPTH) {
    return {
      ok: false,
      reason: "depth",
      detail:
        "Depth limit reached: a sub-agent may not spawn further agents (max depth " +
        MAX_DELEGATION_DEPTH +
        "). Do this work yourself or hand it back to the parent.",
    };
  }
  const fanoutCeiling = maxChildrenForDepth(input.depth);
  if (input.siblings >= fanoutCeiling) {
    return {
      ok: false,
      reason: "fanout",
      detail:
        "Fan-out limit reached: at most " +
        fanoutCeiling +
        " running sub-agents per agent. Finish or cancel one before spawning another.",
    };
  }
  const parentBudget = input.parentBudget ?? null;
  const requested = input.requestedBudget ?? null;
  if (parentBudget !== null && requested !== null && parentBudget > 0) {
    const ceiling = Math.floor(parentBudget * DELEGATION_BUDGET_SHARE);
    if (requested > ceiling) {
      return {
        ok: false,
        reason: "budget",
        detail:
          "Budget limit: a delegated task may use at most " +
          Math.round(DELEGATION_BUDGET_SHARE * 100) +
          "% of the caller budget (" +
          ceiling +
          " tokens), asked for " +
          requested +
          ".",
      };
    }
  }
  return { ok: true };
}
