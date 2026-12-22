/**
 * 一次 tick 的决策机 —— 整个自动 loop 的**唯一驱动力**。
 *
 * 为什么是纯函数：tick 的每个分支都要能用假任务复现。"能不能停下来"是这个系统
 * 最容易写坏、也最难在真项目上观察的性质（要烧几百万 token 才暴露），只有纯函数
 * 才能用几十行单测把它钉死。
 *
 * 熔断哲学：**不数数字，只问 DAG 上的事实问题。**
 *   - 有可派的活 → 派（再慢也不砍）
 *   - 有活跑着 → 等（再久也不砍）
 *   - 没有可派、也没有在跑、但还有没终结的节点 → **死锁**，停
 * 死锁检测不需要猜任何阈值，所以它不会误杀"一个跑了三小时的大任务"。
 */
import {
  splittableBlockedNodes,
  markRunning,
  markVerified,
  openNodes,
  readyNodes,
  recordFailure,
  recordUsage,
  splitNode,
  totalUsage,
  type PlanNode,
  type ProjectPlan,
} from "./project-plan.ts";

/** 同时在跑的任务数上限。没有它，tick 会一次把整张图全派出去。 */
export const DEFAULT_MAX_PARALLEL = 3;

export type TickDecision =
  | { kind: "budget-exhausted"; tokensUsed: number; tokenCap: number; usdUsed: number; usdCap: number; reason?: "token" | "usd" | "time" }
  | { kind: "complete"; verified: number; total: number; blocked: string[] }
  | { kind: "dispatch"; nodes: string[] }
  | { kind: "split"; taskId: string; reason: string }
  // 有人审门挂着：不是死锁，是**在等人**。这两件事必须分开 —— 死锁要人救，等人只要人等。
  | { kind: "awaiting-approval"; taskId: string }
  | { kind: "stalled"; pending: string[]; blockedBy: string[] }
  | { kind: "wait"; running: string[] };

export interface TickInput {
  plan: ProjectPlan;
  maxParallel?: number;
  /** Q8：允许 blocked 自动拆分一次。关掉就退化成"blocked 一律等人"。 */
  splitEnabled?: boolean;
  /** 挂着人审门的任务 id。有它就停下等人，不派活、也不算死锁。 */
  pendingApprovals?: readonly string[];
  /** 事前熔断余量（feature2）：已用 + 余量 >= 上限 就不再派新活。0 = 到上限才停。 */
  reserveTokens?: number;
  reserveUsd?: number;
  /** 本轮已跑时长；timeBudgetMs 未给 = 不按时长熔断。 */
  elapsedMs?: number;
  timeBudgetMs?: number;
}

/**
 * 判定优先级（顺序不能改）：
 *   1. 全部终结 —— **先于预算**：活都干完了还在报"超预算"是误导，那时已经不会再花钱
 *   2. 预算耗尽 —— 硬顶压过派活/拆分/等待
 *   3. 派活 —— 先把能干干了（拆分有风险，能不打就不打）
 *   4. 拆分 —— 解锁被 blocked 挡住的活
 *   5. 死锁 —— 无活可派、无活在跑、却有未终结节点
 *   6. 等 —— 有活跑着
 */
export function decideTick(input: TickInput): TickDecision {
  const { plan } = input;
  const maxParallel = Math.max(1, input.maxParallel ?? DEFAULT_MAX_PARALLEL);
  const splitEnabled = input.splitEnabled ?? true;

  // 人审门优先于一切：活已经干完、只差一句"可以"，这时继续派活等于让人审失去意义。
  const awaiting = input.pendingApprovals ?? [];
  if (awaiting.length > 0) {
    const taskId = plan.nodes.find((node) => awaiting.includes(node.taskId) && node.status !== "verified")?.taskId ?? awaiting[0];
    return { kind: "awaiting-approval", taskId };
  }

  const open = openNodes(plan);
  if (open.length === 0) {
    return {
      kind: "complete",
      verified: plan.nodes.filter((node) => node.status === "verified").length,
      total: plan.nodes.length,
      blocked: plan.nodes.filter((node) => node.status === "blocked").map((node) => node.taskId),
    };
  }

  const usage = totalUsage(plan);
  const reserveTokens = Math.max(0, input.reserveTokens ?? 0);
  const reserveUsd = Math.max(0, input.reserveUsd ?? 0);
  const tokenHit = usage.tokens >= Math.max(0, plan.tokenCap - reserveTokens);
  const usdHit = plan.usdCap > 0 && usage.usd >= Math.max(0, plan.usdCap - reserveUsd);
  const timeHit = input.timeBudgetMs !== undefined && (input.elapsedMs ?? 0) >= input.timeBudgetMs;
  if (tokenHit || usdHit || timeHit) {
    return {
      kind: "budget-exhausted",
      tokensUsed: usage.tokens,
      tokenCap: plan.tokenCap,
      usdUsed: usage.usd,
      usdCap: plan.usdCap,
      reason: timeHit ? "time" : tokenHit ? "token" : "usd",
    };
  }

  const running = plan.nodes.filter((node) => node.status === "running");
  const ready = readyNodes(plan);
  const slots = maxParallel - running.length;
  if (ready.length > 0 && slots > 0) {
    return { kind: "dispatch", nodes: ready.slice(0, slots).map((node) => node.taskId) };
  }

  if (splitEnabled) {
    const candidate = splittableBlockedNodes(plan)[0];
    if (candidate) {
      return {
        kind: "split",
        taskId: candidate.taskId,
        reason: candidate.blockedReason ?? "blocked",
      };
    }
  }

  if (running.length > 0) return { kind: "wait", running: running.map((node) => node.taskId) };

  return {
    kind: "stalled",
    pending: open.filter((node) => node.status === "pending").map((node) => node.taskId),
    // 所有没被拆掉的 blocked 都是"为什么停下来"的原因，不只是挡住别人的那些。
    blockedBy: plan.nodes
      .filter((node) => node.status === "blocked" && node.splitInto.length === 0)
      .map((node) => node.taskId),
  };
}

export interface PlanSummary {
  total: number;
  verified: number;
  pending: number;
  running: number;
  blocked: number;
  split: number;
  tokens: number;
  usd: number;
}

export function summarizePlan(plan: ProjectPlan): PlanSummary {
  const usage = totalUsage(plan);
  const count = (predicate: (node: PlanNode) => boolean): number => plan.nodes.filter(predicate).length;
  return {
    total: plan.nodes.length,
    verified: count((node) => node.status === "verified"),
    pending: count((node) => node.status === "pending"),
    running: count((node) => node.status === "running"),
    blocked: count((node) => node.status === "blocked" && node.splitInto.length === 0),
    split: count((node) => node.splitInto.length > 0),
    tokens: usage.tokens,
    usd: usage.usd,
  };
}

// ---------------------------------------------------------------------------
// 假任务驱动：用确定性行为证明 loop 能跑通、能停、会报死锁
// ---------------------------------------------------------------------------

export interface FakeLoopSplit {
  taskId: string;
}

export interface FakeVerifyResult {
  ok: boolean;
  fingerprint?: string;
}

export interface FakeLoopOptions {
  plan: ProjectPlan;
  /** 这次尝试的 verify 会不会绿。拿得到节点本身（含 attempt），所以能写"第二次才过"。 */
  verifyPass?: (node: PlanNode) => boolean;
  /**
   * 用真命令验收（`runVerify` + `applyVerifyOutcome`）。给了它就盖过 `verifyPass`。
   *
   * 这是骨架和真实 verify 之间唯一的一道缝：driver 换掉 worker 的实现，verdict 的来源
   * 从"写死的布尔"变成"真的跑了一条白名单命令"，其余调度逻辑一行不改。
   */
  verifyOnce?: (node: PlanNode) => FakeVerifyResult | Promise<FakeVerifyResult>;
  /** 拆分策略；返回 null = 拆不动 → 转 stalled 等人。 */
  split?: (node: PlanNode, reason: string) => FakeLoopSplit[] | null;
  /** 失败指纹。默认按任务固定，配合 verifyPass 就能演"一直同一个错"。 */
  fingerprint?: (node: PlanNode) => string;
  maxParallel?: number;
  splitEnabled?: boolean;
  /** 每个任务消耗多少 token（模拟计量表）。 */
  tokensPerTask?: number;
  /** 安全上限，防止写坏了单测挂住。 */
  maxTicks?: number;
}

export interface FakeLoopTrace {
  tick: number;
  decision: TickDecision["kind"];
  detail: string;
}

export interface FakeLoopResult {
  plan: ProjectPlan;
  trace: FakeLoopTrace[];
  ticks: number;
  outcome: "complete" | "stalled" | "budget-exhausted" | "max-ticks";
}

/**
 * 用同步假任务把 tick 跑到底。
 *
 * 假任务在**同一个 tick 内**完成（派出去 → 立刻出 verify 结果），所以 tick 边界上
 * 永远不会出现 running。这让结果完全确定，单测可复现 —— 真跑时 running 由真实
 * worker 决定，那时 `wait` 分支才会被走到。
 */
export async function runFakeLoop(options: FakeLoopOptions): Promise<FakeLoopResult> {
  let plan = options.plan;
  const maxTicks = options.maxTicks ?? 200;
  const tokensPerTask = options.tokensPerTask ?? 1_000;
  const fingerprint = options.fingerprint ?? ((node) => `fp-${node.taskId}`);
  const trace: FakeLoopTrace[] = [];

  for (let tick = 1; tick <= maxTicks; tick += 1) {
    const decision = decideTick({
      plan,
      maxParallel: options.maxParallel,
      splitEnabled: options.splitEnabled,
    });

    if (decision.kind === "complete") {
      trace.push({ tick, decision: decision.kind, detail: `${decision.verified}/${decision.total} verified` });
      return { plan, trace, ticks: tick, outcome: "complete" };
    }
    if (decision.kind === "budget-exhausted") {
      trace.push({
        tick,
        decision: decision.kind,
        detail: `${decision.tokensUsed}/${decision.tokenCap} tokens`,
      });
      return { plan, trace, ticks: tick, outcome: "budget-exhausted" };
    }
    if (decision.kind === "stalled") {
      trace.push({
        tick,
        decision: decision.kind,
        detail: `pending=${decision.pending.join(",")} blockedBy=${decision.blockedBy.join(",")}`,
      });
      return { plan, trace, ticks: tick, outcome: "stalled" };
    }
    if (decision.kind === "wait") {
      // 假任务在 tick 内就结束，走到这里说明状态机有环 —— 直接失败比挂住强。
      trace.push({ tick, decision: decision.kind, detail: decision.running.join(",") });
      return { plan, trace, ticks: tick, outcome: "max-ticks" };
    }
    // 假 loop 不喂 pendingApprovals：真走到这里说明调用方给了门却没给批复入口，按卡住处理。
    if (decision.kind === "awaiting-approval") {
      trace.push({ tick, decision: decision.kind, detail: decision.taskId });
      return { plan, trace, ticks: tick, outcome: "stalled" };
    }
    if (decision.kind === "split") {
      const parent = plan.nodes.find((node) => node.taskId === decision.taskId);
      const children = parent && options.split ? options.split(parent, decision.reason) : null;
      const outcome = children ? splitNode(plan, decision.taskId, children) : null;
      trace.push({
        tick,
        decision: decision.kind,
        detail: outcome && outcome.ok ? `${decision.taskId} -> ${children?.map((c) => c.taskId).join("+")}` : `${decision.taskId} 拆不动`,
      });
      if (!outcome || !outcome.ok) {
        return { plan, trace, ticks: tick, outcome: "stalled" };
      }
      plan = outcome.plan;
      continue;
    }

    // dispatch：派活 → 假 worker 立刻跑完 → verify → 绿就 verified，红就重派/blocked
    plan = markRunning(plan, decision.nodes);
    for (const taskId of decision.nodes) {
      const node = plan.nodes.find((item) => item.taskId === taskId);
      if (!node) continue;
      plan = recordUsage(plan, taskId, { tokens: tokensPerTask });
      const verdict = options.verifyOnce
        ? await options.verifyOnce(node)
        : { ok: options.verifyPass ? options.verifyPass(node) : true, fingerprint: undefined };

      if (verdict.ok) {
        plan = markVerified(plan, taskId);
        trace.push({ tick, decision: "dispatch", detail: `${taskId} attempt#${node.attempt} verified` });
        continue;
      }
      const failure = recordFailure(plan, taskId, verdict.fingerprint || fingerprint(node));
      plan = failure.plan;
      trace.push({
        tick,
        decision: "dispatch",
        detail: failure.blocked
          ? `${taskId} attempt#${node.attempt} failed -> blocked（${failure.reason}）`
          : `${taskId} attempt#${node.attempt} failed -> ${failure.retryMode} attempt#${node.attempt + 1}`,
      });
    }
  }

  return { plan, trace, ticks: maxTicks, outcome: "max-ticks" };
}
