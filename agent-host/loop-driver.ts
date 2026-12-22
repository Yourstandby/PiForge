/**
 * loop 的 IO 层 —— 把纯决策核心（`decideTick`）接到磁盘和 worker 上。
 *
 * 三条纪律，都是前面设计里定死的东西：
 *
 * 1. **单写者**。这个模块是 `.pi/project.json` 唯一的写者，所以不需要锁；反过来，
 *    它不可重入 —— 同时跑两个 `runLoop` 会互相把对方的 running 节点当成崩溃。
 *
 * 2. **状态先落盘再干活**。`markRunning` 之后立刻 save，然后才 await dispatch。
 *    反过来的话，worker 跑到一半驱动崩了，重启后看到一个 pending 节点，会当它从没跑过
 *    再派一次 —— 白烧一轮，而且工作树里已经有一半改动了。
 *
 * 3. **崩溃恢复是"发现"不是"杀"**。启动时看到 running 节点，说明上一个驱动死在半路；
 *    按 Q7 记 `crashes`（**不扣 attempt**，归因在宿主不在 worker），不动工作树。
 *    真 worker 的存活判定属于 TaskRecord 那一层（lease 用 `progressAt`），这里不重复实现。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  loadProjectPlan,
  markRunning,
  setWorkerCwd,
  recordCrash,
  recordFailure,
  recordUsage,
  rearmForCapability,
  reopenForGoto,
  retryModeFor,
  saveProjectPlan,
  splitNode,
  type PlanNode,
  type ProjectPlan,
  type RetryMode,
} from "./project-plan.ts";
import { decideTick, summarizePlan, type PlanSummary, type TickDecision } from "./loop-tick.ts";
import { touchSupervisionBeacon } from "./turnend-guard.ts";
import { writeSessionDigest } from "./session-digest.ts";
import {
  EMPTY_CAPABILITIES,
  detectCapabilityGaps,
  mergeCapabilities,
  parseCapabilityContract,
  planCapabilityRepair,
  type CapabilityContract,
  type CapabilityGap,
} from "./capability-contract.ts";
import { checkArtifacts, loadArtifactSpecs, type ArtifactSpec } from "./artifact-gate.ts";
import { pendingApprovals, pendingApprovalTaskIds, requestApproval, requiresHumanApproval, wasApproved } from "./approval-gate.ts";
import { loadGotoRule } from "./contract-extras.ts";
import { appendKnowledge, loadKnowledge, renderKnowledge, summarizeCompletion } from "./loop-knowledge.ts";
import { appendSessionRecord, seedFailures } from "./loop-session-log.ts";
import { emptyRouterState, loadRouterState, reinforce, saveRouterState, selectCandidate } from "./loop-router.ts";
import { preferenceProfile, type LoopPreference } from "./loop-preferences.ts";
import { backoffMs, type HealingPolicy } from "./loop-healing.ts";
import { checkConstitution, loadConstitution, type Constitution } from "./loop-constitution.ts";
import { appendLoopTrace } from "./loop-trace.ts";
import { allSkills, matchSkills, renderSkills } from "./loop-skills.ts";
import {
  appendFeedback,
  consumePendingFeedback,
  pendingFeedback,
  recordReviewRound,
  renderFeedback,
  reviewRounds,
} from "./feedback-ledger.ts";
import { decideReviewOutcome, type ReviewVerdict } from "./review-round.ts";
import { MAX_REMEMBERED_FAILURES, type FailureNote } from "./worker-task-text.ts";
import { checkVerifyPolicy } from "./verify-policy.ts";
import { applyVerifyOutcome, runVerify, type CommandRunner, type VerifyRunResult } from "./verify-runner.ts";

/** 一次派活的结果。verify 不在这里判定 —— worker 说干完了不算数。 */
export interface DispatchResult {
  /** worker 的收工一句话。有它就写进知识线，给后面的任务省一轮探索。 */
  report?: string;
  /** worker 有没有正常交接（不是"活干对了"）。 */
  ok: boolean;
  /**
   * 这一轮 worker 实际在哪棵树里干活。给了就必须在它里面 verify ——
   * 主仓干净时在 deps.cwd 跑 verify 会全绿，那是假绿。不给 = 同树（老行为）。
   */
  cwd?: string | null;
  /** 本轮 token 消耗：Q6 定的计量表，算在任务头上。 */
  tokensUsed?: number;
  usdSpent?: number;
  /** 宿主进程崩了。归因不在 worker，所以不扣 attempt。 */
  crashed?: boolean;
  error?: string;
}

/**
 * 派活时带给 worker 的上下文。
 *
 * `failures` 是重派能不能收敛的全部依据：机器指纹（判"是不是同一个错"）+
 * 原始输出尾部（判"错在哪一行"）。少了后者，重派就退化成再抽一次卡。
 */
export interface DispatchContext {
  retryMode: RetryMode | null;
  /** 多候选执行者路由选中的候选（只在 deps.dispatchCandidates + 路由开启时出现）。 */
  candidate?: string;
  failures: readonly FailureNote[];
  /**
   * 这次派活被授权的能力（任务契约 needs + 历史缺口补齐的并集）。
   * 派活方据此决定给 worker 开什么工具；不给就等于退回「只读调研」。
   */
  capabilities?: CapabilityContract;
  /**
   * 账本里还没喂过的反馈（人打回 / critic 打回），已渲染成段落。
   * 派活方必须把它原样放进任务文本 —— 少了它，重派就是再抽一次卡。
   */
  feedback?: readonly string[];
  /** 本项目已完成任务的结论（只读事实），已渲染成段落。 */
  knowledge?: readonly string[];
  /** 匹配到的仓库技能（名字 + 路径）。 */
  skills?: readonly string[];
}

export interface SplitRequest {
  node: PlanNode;
  reason: string;
}

export interface LoopDriverDeps {
  cwd: string;
  /** 派活。真实现走 orchestrator worker，测试注入假的。 */
  dispatch: (node: PlanNode, context: DispatchContext) => Promise<DispatchResult>;
  /** 契约里的验收命令。不给就意味这个任务没有判据，直接 blocked。 */
  verifyCommands?: (taskId: string) => Promise<VerifyCommandsResult>;
  /** 让 planner 把 blocked 任务拆成两个更小的。返回 null = 拆不动，转 stalled。 */
  split?: (request: SplitRequest) => Promise<Array<{ taskId: string }> | null>;
  /**
   * 项目级验收：**唯一允许跑全量的地方**（Q2）。
   *
   * 每条切片都绿不代表合起来能跑 —— 两片各自通过、合到一起类型冲突，是并行切片
   * 最典型的翻车方式。所以 `complete` 之前最后一道闸门就是它，跑在 integration
   * 工作树上。计划里声明了却没接线时**不算完成**：声明了不执行，比没声明更糟。
   */
  integrationVerify?: (commands: readonly string[]) => Promise<VerifyRunResult>;
  run?: CommandRunner;
  timeoutMs?: number;
  maxParallel?: number;
  maxTicks?: number;
  /**
   * 评审。不给 = 不做评审（命令绿即 verified，保持老行为）。
   * 给了就必须是只读判据：不能取消 verify，也不能改契约。
   */
  review?: (input: ReviewInput) => Promise<ReviewVerdict>;
  /** 评审最多打回几轮。默认 MAX_REVIEW_ROUNDS。 */
  maxReviewRounds?: number;
  /** 技能根目录之一（`<agentDir>/skills`）。不给就只扫仓库内的 .pi/skills 与 .agents/skills。 */
  agentDir?: string;
  /** 计划文件所在仓库根。默认 deps.cwd。 */
  planRoot?: string;
  now?: () => number;
  onEvent?: (event: LoopEvent) => void;
  /** feature2 开关：false = 关掉事前熔断（退回老行为：到上限才停）。默认 true。 */
  budgetFuse?: boolean;
  /** 事前熔断余量：已用 + 余量 >= 上限 就停派。默认 0（或 env PIFORGE_LOOP_RESERVE_*）。 */
  reserveTokens?: number;
  reserveUsd?: number;
  /** 本轮时长上限（毫秒）。不给 = 不按时长熔断（或 env PIFORGE_LOOP_TIME_BUDGET_MS）。 */
  timeBudgetMs?: number;
  /** 重派时最多带几条失败记录（默认 1，省 token；env PIFORGE_LOOP_FAILURE_CONTEXT）。 */
  failureContextLimit?: number;
  /** 自适应路由开关（默认关；env PIFORGE_LOOP_ROUTER）。攒够样本再开。 */
  routerEnabled?: boolean;
  /** 路由采样用随机源，测试注入用。 */
  routerRandom?: () => number;
  /** 偏好档位（balanced/cost_saver/quality_first/fastest）：显式旋钮 > 档位 > 默认。 */
  preference?: LoopPreference;
  /** 直接覆盖计划的 tokenCap（复杂档宿主注入用）。优先于 env。 */
  tokenCap?: number;
  /** Thought Trail 自动落盘到 .pi/supervision/loop-trace.jsonl（默认 true）。 */
  trace?: boolean;
  /** 自愈退避：重试前按指数退避等待。不给 = 不等（老行为）。 */
  healingPolicy?: HealingPolicy;
  /** 退避等待实现，测试注入用。 */
  sleep?: (ms: number) => Promise<void>;
  /** 内置校验规则（可选）：verify 绿后再查，失败按普通 verify 红重派。 */
  builtinRules?: (input: {
    taskId: string;
    verifyCwd: string;
    commands: readonly string[];
  }) => Promise<{ ok: boolean; problems: string[] }>;
  /** 宪法硬规则覆盖（不给就读 .pi/constitution.json）。 */
  constitution?: Constitution;
  /** 多候选执行者（单模型时给一个也行）：路由开启时按偏好挑一个塞进 DispatchContext.candidate。 */
  dispatchCandidates?: (node: PlanNode) => readonly string[];
  /** 多拆分策略（decompose:<任务类型> 路由候选，路由开启时才生效）。不给 = 老行为。 */
  splitStrategies?: ReadonlyArray<{
    name: string;
    split: (request: SplitRequest) => Promise<Array<{ taskId: string }> | null>;
  }>;
}

function envFlag(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  return !["0", "false", "off", "no"].includes(raw.trim().toLowerCase());
}

function envNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

/** 评审拿到的材料：只有判据和产物，**没有 worker 的对话**（省 token，也没法被话术影响）。 */
export interface ReviewInput {
  taskId: string;
  node: PlanNode;
  brief: string;
  commands: readonly string[];
  /** verify 输出尾部；全绿时为空串。 */
  verifySummary: string;
  /** 产物闸门的结论；没声明产物时为空串。 */
  artifactSummary: string;
}

export type LoopEvent =
  | { type: "recovered"; taskId: string; crashes: number; blocked: boolean }
  | { type: "artifact-missing"; taskId: string; problems: readonly string[]; fingerprint: string }
  | { type: "review"; taskId: string; action: "verify" | "revise" | "escalate"; detail: string }
  | { type: "dispatch"; taskId: string; attempt: number; retryMode: RetryMode | null }
  | { type: "dispatch-failed"; taskId: string; crashed: boolean; reason: string }
  | { type: "verify"; taskId: string; ok: boolean; fingerprint: string; commands: number }
  | { type: "no-verify-commands"; taskId: string; reason: string }
  | { type: "preflight-failed"; taskId: string; reason: string }
  | { type: "split"; taskId: string; children: string[] }
  | { type: "split-failed"; taskId: string; reason: string }
  // 能力缺口：失败证据反推出的「缺什么」，能自动补的当场补上并重派。
  | {
      type: "capability-gap";
      taskId: string;
      gaps: readonly CapabilityGap[];
      capabilities: CapabilityContract;
      autoRepair: boolean;
    }
  // integration-verify-failed 不是 tick 的决定，而是合流后闸门的结论，但它和
  // 其他"为什么停下"一样要出现在同一份事件流里。
  // 人审门挂起：不是死锁，是在等人。人批复后重跑 runLoop 就接上了。
  | { type: "awaiting-approval"; taskId: string; reason: string; artifact: string }
  // 回退重做：任务级换来的 goto_stage。
  | { type: "goto"; taskId: string; target: string; depth: number; reason: string; reopened: readonly string[] }
  | { type: "stop"; decision: TickDecision["kind"] | "integration-verify-failed"; detail: string };

export type VerifyCommandsResult =
  | { ok: true; commands: string[] }
  | { ok: false; code: string; reason: string };

export interface LoopRunResult {
  /** 没有计划 / 计划不可用时为 null —— 不伪造一个空计划骗调用方。 */
  plan: ProjectPlan | null;
  ticks: number;
  outcome:
    | "complete"
    | "integration-verify-failed"
    | "stalled"
    | "budget-exhausted"
    | "no-plan"
    | "plan-invalid"
    | "awaiting-approval"
    | "max-ticks";
  /** 停下时给人和给主脑看的一句话。 */
  detail: string;
  events: LoopEvent[];
  summary: PlanSummary;
}

/**
 * 从契约里取这个任务的验收命令。
 *
 * 一个任务的所有切片都必须绿 —— 所以这里是**并集**，不是"任一片绿"。
 * 少了这一条，一个任务只要有一片过就能签收，等于把 Q1 的机器验收又打开一个后门。
 */
export interface TaskContractOk {
  ok: true;
  /** 所有切片 brief 拼成的派活说明（派活文本的正文）。 */
  brief: string;
  /** 契约声明需要的能力（顶层 + 各切片并集）。老契约没有这个字段 = 空集。 */
  needs?: CapabilityContract;
  /** 所有切片 verify 的**并集**：任务全绿才算完成。 */
  commands: string[];
  sliceCount: number;
}

export interface TaskContractFail {
  ok: false;
  code: string;
  reason: string;
}

export type TaskContractSummary = TaskContractOk | TaskContractFail;

/**
 * 读一个任务的契约摘要。
 *
 * 一个任务的所有切片都必须绿 —— 所以 verify 是**并集**，不是"任一片绿"。
 * 少了这一条，一个任务只要有一片过就能签收，等于把机器验收又打开一个后门。
 */
export function loadTaskContract(cwd: string, taskId: string): TaskContractSummary {
  const file = join(cwd, ".pi", "tasks", taskId, "contract.json");
  if (!existsSync(file)) {
    return { ok: false, code: "E_CONTRACT_MISSING", reason: `没有契约：${file}` };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    return { ok: false, code: "E_CONTRACT_JSON", reason: `契约不是合法 JSON：${String(error)}` };
  }

  const slices = (parsed as { slices?: unknown })?.slices;
  if (!Array.isArray(slices) || slices.length === 0) {
    return { ok: false, code: "E_NO_SLICES", reason: "契约里没有切片，无法判定完成" };
  }

  const commands: string[] = [];
  const briefs: string[] = [];
  let needs: CapabilityContract = EMPTY_CAPABILITIES;
  // 顶层 needs 对所有切片生效；切片自己的 needs 再并进来（并集，不互相覆盖）。
  const topLevel = parseCapabilityContract((parsed as { needs?: unknown })?.needs);
  if (!topLevel.ok) {
    return { ok: false, code: topLevel.code, reason: topLevel.reason };
  }
  needs = mergeCapabilities(needs, topLevel.contract);
  for (const slice of slices) {
    const entry = (slice ?? {}) as { id?: unknown; verify?: unknown; brief?: unknown };
    const sliceId = String(entry.id ?? "?");
    const verify = entry.verify;
    if (!Array.isArray(verify) || verify.length === 0) {
      return { ok: false, code: "E_VERIFY_EMPTY", reason: `切片 ${sliceId} 没有验收命令` };
    }
    for (const item of verify) {
      const command = typeof item === "string" ? item.trim() : "";
      if (command) commands.push(command);
    }
    const brief = typeof entry.brief === "string" ? entry.brief.trim() : "";
    if (brief) briefs.push(`[${sliceId}] ${brief}`);
    const sliceNeeds = parseCapabilityContract((slice as { needs?: unknown })?.needs);
    if (!sliceNeeds.ok) {
      return { ok: false, code: sliceNeeds.code, reason: `切片 ${sliceId}：${sliceNeeds.reason}` };
    }
    needs = mergeCapabilities(needs, sliceNeeds.contract);
  }

  if (commands.length === 0) {
    return { ok: false, code: "E_VERIFY_EMPTY", reason: "契约里没有任何验收命令" };
  }

  return {
    ok: true,
    brief: briefs.length > 0 ? briefs.join("\n\n") : "",
    needs,
    commands,
    sliceCount: slices.length,
  };
}

export function loadTaskVerifyCommands(cwd: string, taskId: string): VerifyCommandsResult {
  const summary = loadTaskContract(cwd, taskId);
  return summary.ok
    ? { ok: true, commands: summary.commands }
    : { ok: false, code: summary.code, reason: summary.reason };
}

/**
 * 合流后的整体验收。返回 null = 通过，否则返回"为什么不算完成"。
 *
 * 三条都要挡：
 *   1. 计划声明了 integrationVerify 但调用方没接线 —— 声明不执行比不声明更糟；
 *   2. 命令本身不合规（这里是唯一允许 `--full` 的地方，scope 传 integration）；
 *   3. 真的跑红了。
 */
async function runIntegrationVerify(plan: ProjectPlan, deps: LoopDriverDeps): Promise<string | null> {
  const commands = plan.integrationVerify;
  if (commands.length === 0) return null;

  if (!deps.integrationVerify) {
    return `计划声明了 ${commands.length} 条 integrationVerify，但没有接线，无法确认整体没被破坏`;
  }

  const policy = checkVerifyPolicy(commands, "integration");
  if (!policy.ok) {
    const first = policy.rejections[0];
    return `integrationVerify 命令不合规（${first?.code ?? "E_NOT_WHITELISTED"}）：${first?.reason ?? ""}`;
  }

  const verdict = await deps.integrationVerify(commands);
  if (verdict.ok) return null;
  const failing = verdict.outcomes.find((outcome) => (outcome.exitCode ?? 1) !== 0 || outcome.timedOut);
  return `合流后整体验收失败（指纹 ${verdict.fingerprint}）${
    failing ? `：\`${failing.command}\` 退出码 ${String(failing.exitCode)}` : ""
  }`;
}

function tailOf(text: string, limit = 120): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= limit ? flat : `…${flat.slice(-limit)}`;
}

/**
 * 跑一个 loop 直到它停。
 *
 * 对外只有五种正当理由（与 desktop-loop-extension 的提示词一致）：
 *   complete / awaiting-approval / stalled / budget-exhausted / integration-verify-failed。
 * 另有 no-plan / plan-invalid / max-ticks 三个内部状态：
 *   - no-plan、plan-invalid 是「还没开始」，不是跑完；
 *   - max-ticks 是安全阀——触发就说明决策机有环，属于 bug 而不是正常结局，
 *     所以不能并进 stalled，否则调度环会被伪装成「没进展」。
 */
export async function runLoop(deps: LoopDriverDeps): Promise<LoopRunResult> {
  const planRoot = deps.planRoot ?? deps.cwd;
  const now = deps.now ?? (() => Date.now());
  const startedAt = now();
  const profile = deps.preference ? preferenceProfile(deps.preference) : null;
  const budgetFuse = deps.budgetFuse ?? envFlag("PIFORGE_LOOP_BUDGET_FUSE", true);
  const reserveTokens = deps.reserveTokens ?? envNumber("PIFORGE_LOOP_RESERVE_TOKENS", profile?.reserveTokens ?? 0);
  const reserveUsd = deps.reserveUsd ?? envNumber("PIFORGE_LOOP_RESERVE_USD", 0);
  const timeBudgetMsRaw = deps.timeBudgetMs ?? envNumber("PIFORGE_LOOP_TIME_BUDGET_MS", 0);
  const timeBudgetMs = timeBudgetMsRaw > 0 ? timeBudgetMsRaw : undefined;
  const failureContextLimit = Math.max(1, Math.trunc(deps.failureContextLimit ?? envNumber("PIFORGE_LOOP_FAILURE_CONTEXT", profile?.failureContextLimit ?? 1)));
  const routerEnabled = deps.routerEnabled ?? envFlag("PIFORGE_LOOP_ROUTER", profile?.routerEnabled ?? false);
  const healingPolicy = deps.healingPolicy ?? null;
  const constitution = deps.constitution ?? loadConstitution(deps.cwd);
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let routerState = routerEnabled ? loadRouterState(deps.cwd) : emptyRouterState();
  const routerRandom = deps.routerRandom ?? Math.random;
  const splitPicks = new Map<string, { kind: string; candidate: string }>();
  const maxTicks = Math.max(1, deps.maxTicks ?? 100);
  const events: LoopEvent[] = [];
  const traceEnabled = deps.trace ?? true;
  const emit = (event: LoopEvent) => {
    events.push(event);
    if (traceEnabled) appendLoopTrace(planRoot, event);
    deps.onEvent?.(event);
    /*
     * 监督心跳：每 tick 打一次。收尾守卫（turnend-guard）靠它区分
     * 「loop 还活着、只是慢」和「loop 死了、活还挂着」—— 没有心跳它就得把停下的活续上，
     * 心跳新鲜时它一律不打扰。
     */
    touchSupervisionBeacon(planRoot);
  };
  const save = (plan: ProjectPlan): ProjectPlan => saveProjectPlan(planRoot, plan, now());

  const loaded = loadProjectPlan(planRoot);
  if (loaded === null) {
    return {
      plan: null,
      ticks: 0,
      outcome: "no-plan",
      detail: `没有 ${join(".pi", "project.json")}：连计划都没有，不知道要干什么`,
      events,
      summary: { total: 0, verified: 0, pending: 0, running: 0, blocked: 0, split: 0, tokens: 0, usd: 0 },
    };
  }
  if (!loaded.ok) {
    return {
      plan: null,
      ticks: 0,
      outcome: "plan-invalid",
      detail: `计划不可用：${loaded.errors.map((error) => `[${error.code}] ${error.message}`).join("；")}`,
      events,
      summary: { total: 0, verified: 0, pending: 0, running: 0, blocked: 0, split: 0, tokens: 0, usd: 0 },
    };
  }

  let plan = loaded.plan;
  /* 第一拍立刻打：run 刚起来就崩也不会留下「从未有心跳」的假死状态。 */
  touchSupervisionBeacon(planRoot);
  /*
   * 冷启动摘要：一次写全（锁 / 计划计数 / 心跳 / 未决决策 / 缺源标 ABSENT），
   * 下次会话读这一份就够，不必再逐个读它汇总过的源。写不进去就算了 —— 摘要不是前置条件。
   */
  writeSessionDigest({ cwd: planRoot, now: now(), lastBeatAt: now() });

  // 每个任务最近几次失败的原文。只在内存里：崩溃后重派会丢掉旧输出，
  // 但 attempt 计数和指纹都在计划文件里有，闸门本身不受影响。
  /**
   * 能力账本：任务 id → 已授权能力。初始来自契约 needs，失败反推出缺口后并进来。
   * 只在内存里 —— 补能力发生在同一次 run 内；跨 run 重来一遍也无害，只是慢一次。
   */
  const capabilitiesByTask = new Map<string, CapabilityContract>();
  const repairsByTask = new Map<string, number>();
  const MAX_CAPABILITY_REPAIRS = 2;
  const capabilitiesOf = (taskId: string): CapabilityContract => {
    const known = capabilitiesByTask.get(taskId);
    if (known) return known;
    const summary = loadTaskContract(deps.cwd, taskId);
    const seeded = summary.ok ? (summary.needs ?? EMPTY_CAPABILITIES) : EMPTY_CAPABILITIES;
    capabilitiesByTask.set(taskId, seeded);
    return seeded;
  };
  /**
   * 失败 → 缺口 → 补能力 → 重派：能自动补的当场补上并返回 true，调用方据此把节点
   * 重新武装（而不是记成终态失败）。补不了的把缺口写进事件流，交给人/主 agent。
   */
  const tryRepairCapability = (taskId: string, evidence: string): boolean => {
    const repairs = repairsByTask.get(taskId) ?? 0;
    const gaps = detectCapabilityGaps(evidence);
    if (gaps.length === 0) return false;
    const repair = planCapabilityRepair(gaps);
    if (!repair.repairable || repairs >= MAX_CAPABILITY_REPAIRS) {
      emit({
        type: "capability-gap",
        taskId,
        gaps,
        capabilities: capabilitiesOf(taskId),
        autoRepair: false,
      });
      return false;
    }
    const next = mergeCapabilities(capabilitiesOf(taskId), repair.added);
    capabilitiesByTask.set(taskId, next);
    repairsByTask.set(taskId, repairs + 1);
    emit({ type: "capability-gap", taskId, gaps, capabilities: next, autoRepair: true });
    return true;
  };

  /** 同一次 run 里每个任务回退过几次。跨 run 不累计：新一次 run 是新的判断窗口。 */
  const gotoDepth = new Map<string, number>();
  const failuresByTask = new Map<string, FailureNote[]>();
  // 上一轮 run 的失败原文还在任务目录里（session.jsonl）：接着用，别让 worker 从零猜。
  for (const [taskId, notes] of seedFailures(deps.cwd, plan.nodes.map((node) => node.taskId))) {
    if (notes.length > 0) failuresByTask.set(taskId, notes);
  }
  const rememberFailure = (taskId: string, note: FailureNote): void => {
    const list = failuresByTask.get(taskId) ?? [];
    list.push(note);
    failuresByTask.set(taskId, list.slice(-MAX_REMEMBERED_FAILURES));
  };
  const outputTailOf = (outcomes: ReadonlyArray<{ stdout: string; stderr: string }>): string => {
    const last = outcomes[outcomes.length - 1];
    if (!last) return "";
    return `${last.stdout}\n${last.stderr}`.trim();
  };

  // 崩溃恢复：留下 running 节点说明上一个驱动死在半路。
  for (const node of plan.nodes.filter((item) => item.status === "running")) {
    const recovered = recordCrash(plan, node.taskId);
    plan = recovered.plan;
    emit({
      type: "recovered",
      taskId: node.taskId,
      crashes: plan.nodes.find((item) => item.taskId === node.taskId)?.crashes ?? 0,
      blocked: recovered.blocked,
    });
  }
  plan = save(plan);

  let verifyLock: Promise<unknown> = Promise.resolve();
  const serialVerify = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = verifyLock.then(fn, fn);
    verifyLock = run.catch(() => undefined);
    return run;
  };

  // env 可覆盖 tokenCap（不改计划文件），用于临时放宽/收紧预算；deps.tokenCap 优先。
  const tokenCapOverride = deps.tokenCap ?? envNumber("PIFORGE_LOOP_TOKEN_CAP", 0);
  if (tokenCapOverride > 0 && plan.tokenCap !== tokenCapOverride) {
    plan = save({ ...plan, tokenCap: tokenCapOverride });
  }

  for (let tick = 1; tick <= maxTicks; tick += 1) {
    const decision = decideTick({
      plan,
      maxParallel: deps.maxParallel ?? profile?.maxParallel,
      pendingApprovals: pendingApprovalTaskIds(deps.cwd),
      ...(budgetFuse
        ? {
            reserveTokens,
            reserveUsd,
            elapsedMs: now() - startedAt,
            ...(timeBudgetMs === undefined ? {} : { timeBudgetMs }),
          }
        : {}),
    });

    if (decision.kind === "complete") {
      const barrier = await runIntegrationVerify(plan, deps);
      if (barrier) {
        emit({ type: "stop", decision: "integration-verify-failed", detail: barrier });
        return {
          plan,
          ticks: tick,
          outcome: "integration-verify-failed",
          detail: barrier,
          events,
          summary: summarizePlan(plan),
        };
      }
      emit({ type: "stop", decision: decision.kind, detail: `${decision.verified}/${decision.total} verified` });
      return {
        plan,
        ticks: tick,
        outcome: "complete",
        detail:
          decision.blocked.length > 0
            ? `全部任务已终结，但 ${decision.blocked.join(", ")} 是 blocked`
            : `${decision.verified}/${decision.total} 全部 verified`,
        events,
        summary: summarizePlan(plan),
      };
    }

    if (decision.kind === "budget-exhausted") {
      emit({
        type: "stop",
        decision: decision.kind,
        detail: `${decision.tokensUsed}/${decision.tokenCap} tokens`,
      });
      return {
        plan,
        ticks: tick,
        outcome: "budget-exhausted",
        detail: `预算耗尽：${decision.tokensUsed}/${decision.tokenCap} tokens`,
        events,
        summary: summarizePlan(plan),
      };
    }

    if (decision.kind === "awaiting-approval") {
      const pending = pendingApprovals(deps.cwd).find((item) => item.taskId === decision.taskId);
      emit({
        type: "awaiting-approval",
        taskId: decision.taskId,
        reason: pending?.reason ?? "等你看产物",
        artifact: pending?.artifact ?? "",
      });
      return {
        plan,
        ticks: tick,
        outcome: "awaiting-approval",
        detail: `等你批 ${decision.taskId}：${pending?.reason ?? "看产物"}（批复后重跑 loop_run 即可续上）`,
        events,
        summary: summarizePlan(plan),
      };
    }

    if (decision.kind === "stalled") {
      emit({
        type: "stop",
        decision: decision.kind,
        detail: `pending=${decision.pending.join(",")} blockedBy=${decision.blockedBy.join(",")}`,
      });
      return {
        plan,
        ticks: tick,
        outcome: "stalled",
        detail: `死锁：${decision.blockedBy.length > 0 ? `${decision.blockedBy.join(", ")} blocked` : "没有可派节点"}`,
        events,
        summary: summarizePlan(plan),
      };
    }

    if (decision.kind === "wait") {
      // 派活是同步 await 的，tick 边界上不该有 running。走到这里说明状态机有环。
      emit({ type: "stop", decision: decision.kind, detail: decision.running.join(",") });
      return {
        plan,
        ticks: tick,
        outcome: "max-ticks",
        detail: `状态机没有推进：${decision.running.join(", ")} 一直 running`,
        events,
        summary: summarizePlan(plan),
      };
    }

    if (decision.kind === "split") {
      const node = plan.nodes.find((item) => item.taskId === decision.taskId);
      let splitFn = deps.split;
      let splitPick: { kind: string; candidate: string } | null = null;
      const strategies = deps.splitStrategies ?? [];
      if (routerEnabled && node && strategies.length > 0) {
        const kind = "decompose:" + decision.taskId.replace(/[-_]?\d+$/, "");
        const name = selectCandidate(routerState, kind, strategies.map((item) => item.name), routerRandom);
        splitFn = strategies.find((item) => item.name === name)?.split;
        splitPick = { kind, candidate: name };
      }
      const children = node && splitFn ? await splitFn({ node, reason: decision.reason }) : null;
      const outcome = node && children ? splitNode(plan, node.taskId, children) : null;
      if (!outcome || !outcome.ok) {
        const reason = outcome?.reason ?? "拆分策略没有给出子任务";
        emit({ type: "split-failed", taskId: decision.taskId, reason });
        plan = save(plan);
        return {
          plan,
          ticks: tick,
          outcome: "stalled",
          detail: `${decision.taskId} 拆不动（${reason}），需要人介入`,
          events,
          summary: summarizePlan(plan),
        };
      }
      plan = save(outcome.plan);
      if (splitPick) splitPicks.set(decision.taskId, splitPick);
      emit({ type: "split", taskId: decision.taskId, children: children?.map((child) => child.taskId) ?? [] });
      continue;
    }

    // dispatch：一个 tick 内串行派。同树并行 + 树级 verify 会互相干扰（`tsc --noEmit`
    // 看的是整棵树），所以并发只能交给 maxParallel 控制"每个 tick 试几个"。
    await Promise.all(decision.nodes.map(async (taskId) => {
      const current = plan.nodes.find((item) => item.taskId === taskId);
      if (!current) return;

      // **派活前**先确认这活有可执行的判据。
      // 跑完一整个 worker 才发现 verify 命令根本不许自动跑，等于白烧一轮 —— 而且烧在
      // 最贵的那一步。契约缺 verify / 用了 npm run dev 这类命令，在这里就停下，
      // 一个 worker 都不派。
      const commands = deps.verifyCommands
        ? await deps.verifyCommands(taskId)
        : loadTaskVerifyCommands(deps.cwd, taskId);
      if (!commands.ok) {
        plan = save(
          applyVerifyOutcome(plan, taskId, {
            ok: false,
            fingerprint: "",
            rejected: { command: "", code: commands.code, reason: commands.reason },
          }).plan,
        );
        emit({ type: "no-verify-commands", taskId, reason: commands.reason });
        return;
      }
      const policy = checkVerifyPolicy(commands.commands);
      if (!policy.ok) {
        const first = policy.rejections[0];
        const reason = policy.rejections
          .map((item) => `${item.code} ${item.command || "(空)"}：${item.reason}`)
          .join("；");
        plan = save(
          applyVerifyOutcome(plan, taskId, {
            ok: false,
            fingerprint: "",
            rejected: { command: first?.command ?? "", code: first?.code ?? "E_NOT_WHITELISTED", reason },
          }).plan,
        );
        emit({ type: "preflight-failed", taskId, reason });
        return;
      }

      const constitutional = checkConstitution(constitution, { taskId, commands: commands.commands });
      if (!constitutional.ok) {
        const reason = constitutional.violations.join("；");
        plan = save(
          applyVerifyOutcome(plan, taskId, {
            ok: false,
            fingerprint: "",
            rejected: { command: "", code: "E_CONSTITUTION", reason },
          }).plan,
        );
        emit({ type: "preflight-failed", taskId, reason });
        return;
      }

      // Q5 的分档：1-2 次续跑、第 3 次换脑；attempt 0 = 首次派活，不是"重派"。
      let retryMode: RetryMode | null = current.attempt === 0 ? null : retryModeFor(current.attempt);
      let routePick: { kind: string; candidate: RetryMode } | null = null;
      if (routerEnabled && retryMode !== null) {
        const kind = "dispatch:" + taskId.replace(/[-_]?\d+$/, "");
        retryMode = selectCandidate(routerState, kind, ["continue", "fresh-session"], routerRandom) as RetryMode;
        routePick = { kind, candidate: retryMode };
      }

      let candidatePick: { kind: string; candidate: string } | null = null;
      const candidatePool = deps.dispatchCandidates ? [...deps.dispatchCandidates(current)] : [];
      if (routerEnabled && candidatePool.length > 0) {
        const kind = "dispatch:" + taskId.replace(/[-_]?\d+$/, "");
        const chosen = selectCandidate(routerState, kind, candidatePool, routerRandom);
        candidatePick = { kind, candidate: chosen };
      }

      plan = save(markRunning(plan, [taskId]));
      emit({
        type: "dispatch",
        taskId,
        attempt: plan.nodes.find((item) => item.taskId === taskId)?.attempt ?? 0,
        retryMode,
      });

      const attemptNow = Math.max(1, current.attempt);
      // 反馈账本只在派活时读一次，派出去就标已喂：重复喂等于让 worker 围着同一句话转圈。
      const feedback = renderFeedback(pendingFeedback(deps.cwd, taskId));
      const knowledge = renderKnowledge(loadKnowledge(deps.cwd));
      // 技能按这次任务的 brief 匹配：挂错技能比不挂更贵，所以匹配不上就空着。
      const briefForSkills = loadTaskContract(deps.cwd, taskId);
      const skills = renderSkills(
        matchSkills(briefForSkills.ok ? briefForSkills.brief : "", allSkills(deps.cwd, deps.agentDir)),
      );
      appendSessionRecord(deps.cwd, taskId, {
        event: "dispatch",
        attempt: attemptNow,
        retryMode,
        ...(feedback.length > 0 ? { feedback } : {}),
        ...(skills.length > 0 ? { skills } : {}),
      });
      if (healingPolicy && attemptNow > 1) await sleep(backoffMs(attemptNow - 1, healingPolicy));
      const dispatched = await deps.dispatch(current, {
        retryMode,
        failures: (failuresByTask.get(taskId) ?? []).slice(-failureContextLimit),
        capabilities: capabilitiesOf(taskId),
        ...(candidatePick ? { candidate: candidatePick.candidate } : {}),
        ...(feedback.length > 0 ? { feedback } : {}),
        ...(knowledge.length > 0 ? { knowledge } : {}),
        ...(skills.length > 0 ? { skills } : {}),
      });
      if (feedback.length > 0) consumePendingFeedback(deps.cwd, taskId);
      plan = recordUsage(plan, taskId, { tokens: dispatched.tokensUsed ?? 0, usd: dispatched.usdSpent ?? 0 });
      /* 先落盘再干活：worker 树的位置必须和 running 状态一起持久化，否则驱动崩了重启后
         就再也找不到那棵树 —— 只能回落主仓去 verify，也就是假绿。 */
      if (dispatched.cwd !== undefined) plan = save(setWorkerCwd(plan, taskId, dispatched.cwd ?? null));

      if (dispatched.crashed) {
        const recovered = recordCrash(plan, taskId);
        plan = save(recovered.plan);
        emit({ type: "dispatch-failed", taskId, crashed: true, reason: dispatched.error ?? "宿主崩溃" });
        return;
      }

      if (!dispatched.ok) {
        const reason = dispatched.error ?? "worker 失败";
        const fingerprint = `dispatch:${tailOf(reason)}`;
        rememberFailure(taskId, { attempt: attemptNow, fingerprint, outputTail: reason });
        const failed = recordFailure(plan, taskId, fingerprint);
        plan = save(failed.plan);
        emit({ type: "dispatch-failed", taskId, crashed: false, reason });
        // 失败原因是「缺能力」时，补上再重派；否则照旧让 tick 的刹车接管。
        if (tryRepairCapability(taskId, reason)) {
          plan = save(rearmForCapability(plan, taskId));
        }
        return;
      }

      /**
       * verify 的锚点：worker 报了自己的树就用它，否则退回同树（老行为）。
       *
       * 树没了**不许**静默回落主仓：主仓是干净的，verify 会绿，于是「没改动」被验成
       * 「通过了」。这种情况按失败计，让重派或熔断接管。
       */
      const verifyCwd = dispatched.cwd ?? deps.cwd;
      if (dispatched.cwd && !existsSync(dispatched.cwd)) {
        const reason = `E_VERIFY_CWD_GONE worker 工作树已不存在：${dispatched.cwd}（拒绝回落主仓：那会把「没改动」验成绿）`;
        rememberFailure(taskId, { attempt: attemptNow, fingerprint: "verify:cwd-gone", outputTail: reason });
        const gone = recordFailure(plan, taskId, "verify:cwd-gone");
        plan = save(gone.plan);
        emit({ type: "dispatch-failed", taskId, crashed: false, reason });
        return;
      }
      const verdict = await serialVerify(() =>
        runVerify(commands.commands, {
          cwd: verifyCwd,
          run: deps.run,
          timeoutMs: deps.timeoutMs,
        }),
      );
      /**
       * 命令绿不等于活干对了。两道额外的判据依次过：
       *   1. 产物闸门 —— 契约要求的交付物得真的存在（退出码看不见"文件没生成"）；
       *   2. 评审 —— 只有给了 deps.review 才跑，判据只看 brief/命令/产物，不看 worker 的对话。
       * 两者的结论都换成一次普通的失败/重派，不新增状态：状态机越小越不容易写坏。
       */
      let finalVerdict = verdict;
      let rearmed = false;
      // 提到外层：人审门挂起时要拿产物清单写进待批请求。
      let specList: readonly ArtifactSpec[] = [];
      if (verdict.ok) {
        const specs = loadArtifactSpecs(deps.cwd, taskId);
        specList = specs.ok ? specs.specs : [];
        const artifacts = specs.ok
          ? checkArtifacts(verifyCwd, specList)
          : { ok: false as const, problems: [specs.reason], fingerprint: "artifact:contract" };
        const builtin =
          artifacts.ok && deps.builtinRules
            ? await deps.builtinRules({ taskId, verifyCwd, commands: commands.commands })
            : null;
        if (!artifacts.ok) {
          emit({ type: "artifact-missing", taskId, problems: artifacts.problems, fingerprint: artifacts.fingerprint });
          finalVerdict = { ...verdict, ok: false, fingerprint: artifacts.fingerprint };
        } else if (builtin && !builtin.ok) {
          finalVerdict = { ...verdict, ok: false, fingerprint: "builtin:" + builtin.problems.join("；").slice(0, 80) };
        } else if (deps.review) {
          const contract = loadTaskContract(deps.cwd, taskId);
          const review = await deps.review({
            taskId,
            node: current,
            brief: contract.ok ? contract.brief : "",
            commands: commands.commands,
            verifySummary: outputTailOf(verdict.outcomes),
            artifactSummary: specList.length > 0 ? "产物齐：" + specList.map((spec) => spec.path).join(", ") : "",
          });
          const outcome = decideReviewOutcome({
            verdict: review,
            roundsUsed: reviewRounds(deps.cwd, taskId),
            maxRounds: deps.maxReviewRounds,
          });
          emit({
            type: "review",
            taskId,
            action: outcome.action,
            detail: (outcome.action === "verify" ? "评审通过" : outcome.action === "revise" ? outcome.feedback : outcome.reason).slice(0, 300),
          });
          if (outcome.action === "revise") {
            // 打回不扣 attempt：活干得不算错，只是还差意见里说的那部分。
            appendFeedback(deps.cwd, taskId, { source: "critic", text: outcome.feedback });
            recordReviewRound(deps.cwd, taskId);
            plan = save(rearmForCapability(plan, taskId));
            rearmed = true;
          } else if (outcome.action === "escalate") {
            finalVerdict = { ...verdict, ok: false, fingerprint: "review:" + tailOf(outcome.reason) };
          }
        }
      }

      if (!rearmed) {
        /**
         * 人审门：活已经干完、机器也绿了，但契约要求有人看一眼。
         * 不动 verified —— 没批就不算完成；把节点放回 pending 再挂个待批请求，
         * 下一个 tick 会因为 pendingApprovals 停下来等人。
         */
        if (finalVerdict.ok && !wasApproved(deps.cwd, taskId) && requiresHumanApproval(deps.cwd, taskId)) {
          const artifact = specList.map((spec) => spec.path).join(", ");
          const requested = requestApproval(deps.cwd, {
            taskId,
            reason: "机器验收已通过，等你看产物确认",
            artifact,
          });
          const pending = requested.pending.find((item) => item.taskId === taskId);
          emit({
            type: "awaiting-approval",
            taskId,
            reason: pending?.reason ?? "等你看产物",
            artifact,
          });
          plan = save(rearmForCapability(plan, taskId));
          return;
        }

        if (!finalVerdict.ok) {
          rememberFailure(taskId, {
            attempt: attemptNow,
            fingerprint: finalVerdict.fingerprint,
            outputTail: finalVerdict.ok ? "" : outputTailOf(verdict.outcomes),
          });
        } else {
          // 绿了就把旧失败清掉：留着只会让下一轮的上下文被早已修好的噪声占满。
          failuresByTask.delete(taskId);
        }
        const applied = applyVerifyOutcome(plan, taskId, finalVerdict);
        plan = save(applied.plan);
        if (routePick && routerEnabled) {
          routerState = reinforce(routerState, routePick.kind, routePick.candidate, {
            passed: finalVerdict.ok,
            tokens: dispatched.tokensUsed ?? 0,
          });
          saveRouterState(deps.cwd, routerState);
        }
        if (candidatePick && routerEnabled) {
          routerState = reinforce(routerState, candidatePick.kind, candidatePick.candidate, {
            passed: finalVerdict.ok,
            tokens: dispatched.tokensUsed ?? 0,
          });
          saveRouterState(deps.cwd, routerState);
        }
        const splitParent = plan.nodes.find((item) => item.taskId === taskId)?.splitFrom ?? null;
        const pendingSplit = splitParent ? splitPicks.get(splitParent) : null;
        if (pendingSplit && routerEnabled) {
          routerState = reinforce(routerState, pendingSplit.kind, pendingSplit.candidate, {
            passed: finalVerdict.ok,
            tokens: dispatched.tokensUsed ?? 0,
          });
          saveRouterState(deps.cwd, routerState);
        }
        // 通过 = 产生一条可复用的事实。失败不写：错的结论比没有结论更贵。
        if (applied.blocked === false && finalVerdict.ok) {
          appendKnowledge(deps.cwd, {
            taskId,
            attempt: attemptNow,
            commands: commands.commands,
            summary: summarizeCompletion({
              taskId,
              attempt: attemptNow,
              commands: commands.commands,
              report: dispatched.report ?? null,
            }),
          });
        }
        emit({
          type: "verify",
          taskId,
          ok: finalVerdict.ok,
          fingerprint: finalVerdict.fingerprint,
          commands: commands.commands.length,
        });
        // 会话史跨 run 存活：下一次运行同一条任务时，失败原文和指纹都还在。
        appendSessionRecord(deps.cwd, taskId, {
          event: "verify",
          attempt: attemptNow,
          ok: finalVerdict.ok,
          fingerprint: finalVerdict.fingerprint,
          tail: outputTailOf(verdict.outcomes),
        });
        /**
         * 验收红也可能是缺能力（没权限跑那条命令、缺 MCP 的 lint）。同样先补再派，
         * 补不了才让它进 blocked —— 否则「装个工具就能过」的任务会白白 deadlock。
         */
        if (!finalVerdict.ok && tryRepairCapability(taskId, outputTailOf(verdict.outcomes) || finalVerdict.fingerprint)) {
          plan = save(rearmForCapability(plan, taskId));
        }

        /**
         * 回退（goto 的任务级等价物）：契约说"这条活过不去就回到某个任务重做"。
         * 只在真的 blocked 时触发 —— 还能重派的时候回退，等于拿重做掩盖一个能修的小错。
         */
        if (applied.blocked) {
          const rule = loadGotoRule(deps.cwd, taskId);
          const depth = (gotoDepth.get(taskId) ?? 0) + 1;
          if (rule && depth <= rule.maxDepth) {
            const back = reopenForGoto(plan, rule.target);
            if (back.found) {
              gotoDepth.set(taskId, depth);
              plan = save(back.plan);
              emit({
                type: "goto",
                taskId,
                target: rule.target,
                depth,
                reason: applied.reason ?? finalVerdict.fingerprint,
                reopened: back.reopened,
              });
            }
          }
        }
      }
    }));
  }

  return {
    plan,
    ticks: maxTicks,
    outcome: "max-ticks",
    detail: `跑满 ${maxTicks} 个 tick 仍未终结：这是 bug，不是正常结局`,
    events,
    summary: summarizePlan(plan),
  };
}
