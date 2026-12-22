/**
 * 项目级计划（`.pi/project.json`）—— 整个 loop 的**意图层**。
 *
 * 三层真相，别混（崩溃恢复全靠这个划分）：
 *   1. 这里：**意图**（人 / 主脑写的计划 DAG）。崩了必须能原样读回来 → 原子写。
 *   2. git 分支 / 工作树：**事实**（干到哪了、改了什么）。天然持久，重启后扫。
 *   3. `TaskRecord`：**缓存**（查询加速、界面展示）。丢了重算，不当真相。
 *
 * 为什么这里没有「基线倍数」（softMultiple / hardMultiple / baselineTokens）：
 * 基线是"人工做同一件事花多少 token"——这个数测不出来，乘一个假数字只会得到一个
 * 永不触发的熔断器。预算只认**绝对上限**；"是不是空转"交给 `loop-tick` 的
 * 死锁检测回答——它不数任何数字，只回答 DAG 上的一个事实问题：还有没有可派的活。
 *
 * 为什么所有转移都是纯函数、返回新对象：单写者（Q3 定的共享板 + 单写者）意味着
 * 并发只发生在"思考"，不发生在"写状态"。纯函数让每次转移都能单测、能回放。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const PROJECT_PLAN_VERSION = 1;

/** 跨项目 token 硬顶（Q6 兜底）。绝对值，起步 500k，跑两次真实项目再调。 */
export const DEFAULT_TOKEN_CAP = 500_000;

/** 每任务最多跑几次：1-2 续跑，3 换脑；第 3 次还红就 blocked（Q5）。 */
export const MAX_ATTEMPTS = 3;

/** 相同失败指纹连续出现几次就判"不是 agent 笨，是判据/契约有问题"（Q5）。 */
export const MAX_SAME_FINGERPRINT = 2;

/** 崩溃重派不消耗 attempt，但单独计数：总崩溃 2 次说明任务本身会搞崩宿主（Q7）。 */
export const MAX_CRASHES = 2;

export type PlanNodeStatus = "pending" | "running" | "verified" | "blocked";

export interface PlanNode {
  taskId: string;
  /** 只有这些全部 verified 才可派。 */
  dependsOn: string[];
  status: PlanNodeStatus;
  /** 已尝试次数，首次派活 = 1。崩溃不计。 */
  attempt: number;
  /** 崩溃中断次数（不消耗 attempt，单独上限）。 */
  crashes: number;
  /** 相同失败指纹的连续次数。 */
  sameFingerprint: number;
  lastFingerprint: string | null;
  /** 非空 = 本节点是拆出来的，指向拆它的父节点。 */
  splitFrom: string | null;
  /** 非空 = 本节点已拆成这些子节点，终态，不再参与调度（只准拆一次）。 */
  splitInto: string[];
  blockedReason: string | null;
  /**
   * 这一轮的活是在哪棵工作树里干的（worker 的 cwd）。null = 老计划／同树时代。
   *
   * 为什么要记在节点上：orchestrator 早就演化成「一个任务一棵树」，而 verify 还锚在
   * 主仓 deps.cwd —— worker 在 A 树改完、verify 在 B 树（主仓）跑，主仓干净就全绿，
   * 这是**假绿**，比红灯危险得多。记下来，verify 才知道该去哪儿看。
   */
  workerCwd: string | null;
}

export interface PlanUsage {
  tokens: number;
  usd: number;
}

export interface ProjectPlan {
  version: number;
  projectId: string;
  requirement: string;
  nodes: PlanNode[];
  /** 每轮合流后跑一次的验收命令——唯一允许跑全量的地方（Q2）。 */
  integrationVerify: string[];
  tokenCap: number;
  /** 0 = 不设美元上限。 */
  usdCap: number;
  /** 按计划节点 id 记账：聚合是算出来的，不是写出来的（Q6）。 */
  usage: Record<string, PlanUsage>;
  createdAt: number;
  updatedAt: number;
}

export interface PlanError {
  code: string;
  message: string;
  nodeId?: string;
}

export type ParseProjectPlanResult =
  | { ok: true; plan: ProjectPlan }
  | { ok: false; errors: PlanError[] };

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function num(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function strArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map(str).filter(Boolean) : [];
}

export function projectPlanPath(cwd: string): string {
  return join(cwd, ".pi", "project.json");
}

export function newNode(input: {
  taskId: string;
  dependsOn?: string[];
  splitFrom?: string | null;
}): PlanNode {
  return {
    taskId: input.taskId,
    dependsOn: [...(input.dependsOn ?? [])],
    status: "pending",
    attempt: 0,
    crashes: 0,
    sameFingerprint: 0,
    lastFingerprint: null,
    splitFrom: input.splitFrom ?? null,
    splitInto: [],
    blockedReason: null,
    workerCwd: null,
  };
}

/** 记录/清除某一轮的工作树。清空用 null（worker 树被回收后不要留着旧路径）。 */
export function setWorkerCwd(plan: ProjectPlan, taskId: string, cwd: string | null): ProjectPlan {
  return {
    ...plan,
    nodes: plan.nodes.map((node) => (node.taskId === taskId ? { ...node, workerCwd: cwd } : node)),
  };
}

export function emptyPlan(input: {
  projectId: string;
  requirement: string;
  taskIds?: string[];
  now?: number;
}): ProjectPlan {
  const now = input.now ?? Date.now();
  return {
    version: PROJECT_PLAN_VERSION,
    projectId: input.projectId,
    requirement: input.requirement,
    nodes: (input.taskIds ?? []).map((taskId) => newNode({ taskId })),
    integrationVerify: [],
    tokenCap: DEFAULT_TOKEN_CAP,
    usdCap: 0,
    usage: {},
    createdAt: now,
    updatedAt: now,
  };
}

/** 环检测：返回成环的路径（不含重复的收尾节点），空数组 = 无环。 */
export function findDependencyCycle(nodes: readonly PlanNode[]): string[] {
  const byId = new Map(nodes.map((node) => [node.taskId, node]));
  const visited = new Set<string>();
  const stack: string[] = [];
  let found: string[] = [];

  const visit = (id: string): boolean => {
    if (stack.includes(id)) {
      found = [...stack.slice(stack.indexOf(id)), id];
      return true;
    }
    if (visited.has(id)) return false;
    visited.add(id);
    stack.push(id);
    for (const dep of byId.get(id)?.dependsOn ?? []) {
      if (!byId.has(dep)) continue;
      if (visit(dep)) return true;
    }
    stack.pop();
    return false;
  };

  for (const node of nodes) {
    if (visit(node.taskId)) break;
  }
  return found;
}

/**
 * 解析 + 校验。**fail-closed**：任何一处不对就整体不认，绝不"猜着修"。
 * 半个 JSON、拼错的依赖、成环的图，静默接受一个就是让整个 loop 按错的计划跑。
 */
export function parseProjectPlan(raw: unknown): ParseProjectPlanResult {
  const errors: PlanError[] = [];
  if (!isRecord(raw)) {
    return { ok: false, errors: [{ code: "E_PLAN_SHAPE", message: "project.json 必须是对象" }] };
  }

  const version = num(raw.version, PROJECT_PLAN_VERSION);
  if (version !== PROJECT_PLAN_VERSION) {
    errors.push({
      code: "E_PLAN_VERSION",
      message: `不认识的计划版本 ${String(raw.version)}（当前 ${PROJECT_PLAN_VERSION}）`,
    });
  }

  const projectId = str(raw.projectId);
  if (!ID_PATTERN.test(projectId)) {
    errors.push({ code: "E_PROJECT_ID", message: "projectId 缺失或含非法字符" });
  }

  const rawNodes = Array.isArray(raw.nodes) ? raw.nodes : [];
  const seen = new Set<string>();
  const nodes: PlanNode[] = [];

  for (const item of rawNodes) {
    if (!isRecord(item)) {
      errors.push({ code: "E_NODE_SHAPE", message: "nodes 里出现了非对象项" });
      continue;
    }
    const taskId = str(item.taskId);
    if (!ID_PATTERN.test(taskId)) {
      errors.push({ code: "E_TASK_ID", message: `任务 id 非法：${JSON.stringify(item.taskId)}` });
      continue;
    }
    if (seen.has(taskId)) {
      errors.push({ code: "E_TASK_DUP", nodeId: taskId, message: `任务 id 重复：${taskId}` });
      continue;
    }
    seen.add(taskId);

    const status = str(item.status);
    if (status !== "pending" && status !== "running" && status !== "verified" && status !== "blocked") {
      errors.push({
        code: "E_NODE_STATUS",
        nodeId: taskId,
        message: `${taskId} 的 status 非法：${JSON.stringify(item.status)}`,
      });
      continue;
    }

    nodes.push({
      taskId,
      dependsOn: strArray(item.dependsOn),
      status,
      attempt: Math.max(0, Math.trunc(num(item.attempt, 0))),
      crashes: Math.max(0, Math.trunc(num(item.crashes, 0))),
      sameFingerprint: Math.max(0, Math.trunc(num(item.sameFingerprint, 0))),
      lastFingerprint: str(item.lastFingerprint) || null,
      splitFrom: str(item.splitFrom) || null,
      splitInto: strArray(item.splitInto),
      blockedReason: str(item.blockedReason) || null,
      workerCwd: str(item.workerCwd) || null,
    });
  }

  for (const node of nodes) {
    if (node.dependsOn.includes(node.taskId)) {
      errors.push({ code: "E_SELF_DEP", nodeId: node.taskId, message: `${node.taskId} 依赖自己` });
    }
    for (const dep of node.dependsOn) {
      if (!seen.has(dep)) {
        errors.push({
          code: "E_DEP_MISSING",
          nodeId: node.taskId,
          message: `${node.taskId} 依赖了不存在的任务 ${dep}`,
        });
      }
    }
  }

  if (errors.length === 0) {
    const cycle = findDependencyCycle(nodes);
    if (cycle.length > 0) {
      errors.push({ code: "E_DEP_CYCLE", message: `依赖成环：${cycle.join(" -> ")}` });
    }
  }

  const usage: Record<string, PlanUsage> = {};
  if (isRecord(raw.usage)) {
    for (const [key, value] of Object.entries(raw.usage)) {
      if (!isRecord(value)) continue;
      usage[key] = { tokens: Math.max(0, num(value.tokens, 0)), usd: Math.max(0, num(value.usd, 0)) };
    }
  }

  const tokenCap = num(raw.tokenCap, DEFAULT_TOKEN_CAP);
  if (tokenCap <= 0) {
    errors.push({ code: "E_TOKEN_CAP", message: "tokenCap 必须为正数（0 会被当成没上限，等于没有熔断）" });
  }

  if (errors.length > 0) return { ok: false, errors };

  return {
    ok: true,
    plan: {
      version: PROJECT_PLAN_VERSION,
      projectId,
      requirement: str(raw.requirement),
      nodes,
      integrationVerify: strArray(raw.integrationVerify),
      tokenCap,
      usdCap: Math.max(0, num(raw.usdCap, 0)),
      usage,
      createdAt: num(raw.createdAt, Date.now()),
      updatedAt: num(raw.updatedAt, Date.now()),
    },
  };
}

export function loadProjectPlan(cwd: string): ParseProjectPlanResult | null {
  const file = projectPlanPath(cwd);
  if (!existsSync(file)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    return {
      ok: false,
      errors: [{ code: "E_PLAN_JSON", message: `project.json 不是合法 JSON：${String(error)}` }],
    };
  }
  return parseProjectPlan(raw);
}

/**
 * 原子写：先写 `.tmp` 再 rename。
 *
 * 直接 `writeFileSync` 撞上崩溃会留下**语法合法但内容截断**的文件，读回来是空计划，
 * driver 会认为"项目没有任务"然后安静地什么都不做——这比报错难查得多。
 */
export function saveProjectPlan(cwd: string, plan: ProjectPlan, now: number = Date.now()): ProjectPlan {
  const file = projectPlanPath(cwd);
  mkdirSync(dirname(file), { recursive: true });
  const next: ProjectPlan = { ...plan, version: PROJECT_PLAN_VERSION, updatedAt: now };
  const temp = `${file}.tmp`;
  writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  renameSync(temp, file);
  return next;
}

export function nodeById(plan: ProjectPlan, taskId: string): PlanNode | null {
  return plan.nodes.find((node) => node.taskId === taskId) ?? null;
}

/** 终态：verified，或者已拆成子节点（原节点不再调度）。 */
export function isTerminalNode(node: PlanNode): boolean {
  return node.status === "verified" || node.splitInto.length > 0;
}

/** 依赖全部 verified 的 pending 节点 —— 这一 tick 可以派的活。 */
export function readyNodes(plan: ProjectPlan): PlanNode[] {
  const verified = new Set(plan.nodes.filter((node) => node.status === "verified").map((node) => node.taskId));
  return plan.nodes.filter(
    (node) => node.status === "pending" && node.dependsOn.every((dep) => verified.has(dep)),
  );
}

/** 还没终结的节点（pending / running）。全空 = 项目完成。 */
export function openNodes(plan: ProjectPlan): PlanNode[] {
  return plan.nodes.filter((node) => !isTerminalNode(node));
}

/**
 * 还能拆的 blocked 节点。
 *
 * 只挑**原始任务**（`splitFrom === null`）：拆出来的子任务不许再拆。
 * 不封这一层，一条总是失败的链会 2 -> 4 -> 8 -> 16 地长下去，几 tick 就把计划撑爆，
 * 而且每一层都在"看起来更合理"地缩小范围——这不是恢复，是慢性放弃。
 * "只准拆一次"因此是**整棵树只拆一层**，不是"每个节点各拆一次"。
 */
export function splittableBlockedNodes(plan: ProjectPlan): PlanNode[] {
  return plan.nodes.filter(
    (node) => node.status === "blocked" && node.splitInto.length === 0 && node.splitFrom === null,
  );
}

export function totalUsage(plan: ProjectPlan): PlanUsage {
  let tokens = 0;
  let usd = 0;
  for (const entry of Object.values(plan.usage)) {
    tokens += entry.tokens;
    usd += entry.usd;
  }
  return { tokens, usd };
}

function replaceNode(plan: ProjectPlan, taskId: string, patch: (node: PlanNode) => PlanNode): ProjectPlan {
  return {
    ...plan,
    nodes: plan.nodes.map((node) => (node.taskId === taskId ? patch(node) : node)),
  };
}

export function markRunning(plan: ProjectPlan, taskIds: readonly string[]): ProjectPlan {
  const set = new Set(taskIds);
  return {
    ...plan,
    nodes: plan.nodes.map((node) =>
      set.has(node.taskId) && node.status === "pending"
        ? { ...node, status: "running", attempt: Math.max(1, node.attempt) }
        : node,
    ),
  };
}

export function recordUsage(plan: ProjectPlan, taskId: string, delta: Partial<PlanUsage>): ProjectPlan {
  const current = plan.usage[taskId] ?? { tokens: 0, usd: 0 };
  return {
    ...plan,
    usage: {
      ...plan.usage,
      [taskId]: {
        tokens: current.tokens + Math.max(0, delta.tokens ?? 0),
        usd: current.usd + Math.max(0, delta.usd ?? 0),
      },
    },
  };
}

/**
 * 重派策略（Q5）的编码：1-2 续跑同一会话，3 换脑（新会话 + 失败指纹）。
 * 换脑不重置工作区——半成品代码是比消息快照更可靠的上下文。
 */
export type RetryMode = "continue" | "fresh-session";

export function retryModeFor(attempt: number): RetryMode {
  return attempt >= MAX_ATTEMPTS ? "fresh-session" : "continue";
}

/**
 * 补齐能力后重新武装一个节点。
 *
 * 为什么必须归零 sameFingerprint：相同失败指纹的刹车会在第 2 次就把节点判死，
 * 而「上一次是因为缺 bash 权限才失败、这次已经授权了」根本不算同一个错。
 * attempt 不动 —— 重试次数照样要计，能力补齐只有次数上限（caller 负责）。
 */
export function rearmForCapability(plan: ProjectPlan, taskId: string): ProjectPlan {
  const node = nodeById(plan, taskId);
  if (!node) return plan;
  return replaceNode(plan, taskId, (current) => ({
    ...current,
    status: "pending",
    sameFingerprint: 0,
    lastFingerprint: null,
    blockedReason: null,
  }));
}

/**
 * 回到某个任务重做（goto 的任务级等价物）。
 *
 * 为什么连下游一起打回：下游是**在旧结论上**验收通过的，上游一改，它们绿得没有意义。
 * 只回退目标节点，等于留下三个"看起来通过、其实基于错的假设"的节点。
 *
 * attempt 不归零：它们是真实花掉的成本，归零会让预算和刹车一起失准。
 */
export function reopenForGoto(
  plan: ProjectPlan,
  targetTaskId: string,
): { plan: ProjectPlan; reopened: string[]; found: boolean } {
  const target = nodeById(plan, targetTaskId);
  if (!target) return { plan, reopened: [], found: false };

  // 先算传递闭包：谁依赖目标，谁就得跟着重做。
  const dependents = new Set<string>([targetTaskId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const node of plan.nodes) {
      if (dependents.has(node.taskId)) continue;
      if (node.dependsOn.some((dep) => dependents.has(dep))) {
        dependents.add(node.taskId);
        grew = true;
      }
    }
  }

  const reopened = plan.nodes
    .filter((node) => dependents.has(node.taskId) && node.status !== "pending")
    .map((node) => node.taskId);

  const next = plan.nodes.reduce((acc, node) => {
    if (!dependents.has(node.taskId)) return acc;
    return {
      ...acc,
      nodes: acc.nodes.map((item) =>
        item.taskId === node.taskId
          ? { ...item, status: "pending" as const, sameFingerprint: 0, lastFingerprint: null, blockedReason: null }
          : item,
      ),
    };
  }, { ...plan, nodes: plan.nodes });

  return { plan: { ...next, updatedAt: Math.max(plan.updatedAt, Date.now()) }, reopened, found: true };
}

export interface FailureOutcome {
  plan: ProjectPlan;
  blocked: boolean;
  reason: string | null;
  /** 下一次该用哪种重派方式；blocked 时为 null。 */
  retryMode: RetryMode | null;
}

/**
 * 记一次 verify 失败。
 *
 * 两条独立的刹车：
 *   1. 相同指纹连续 N 次 → 不是 agent 笨，是判据/契约有问题 → blocked。
 *   2. attempt 用尽 → 换过脑了还是不行 → blocked。
 * 指纹必须由调用方**机器生成**（verify 输出规范化 + 失败测试名）。用 LLM 摘要的话，
 * 两次相同的失败会得到两段不同的文字，"相同失败"永远判不出来，第 1 条直接失效。
 */
export function recordFailure(plan: ProjectPlan, taskId: string, fingerprint: string): FailureOutcome {
  const node = nodeById(plan, taskId);
  if (!node) return { plan, blocked: false, reason: null, retryMode: null };

  const same = node.lastFingerprint !== null && node.lastFingerprint === fingerprint;
  const sameFingerprint = same ? node.sameFingerprint + 1 : 1;

  if (sameFingerprint >= MAX_SAME_FINGERPRINT) {
    const reason = `相同失败连续 ${sameFingerprint} 次（指纹 ${fingerprint}）：判据或契约有问题，重派没有意义`;
    return {
      plan: replaceNode(plan, taskId, (current) => ({
        ...current,
        status: "blocked",
        sameFingerprint,
        lastFingerprint: fingerprint,
        blockedReason: reason,
      })),
      blocked: true,
      reason,
      retryMode: null,
    };
  }

  if (node.attempt >= MAX_ATTEMPTS) {
    const reason = `已尝试 ${node.attempt} 次仍失败（指纹 ${fingerprint}）`;
    return {
      plan: replaceNode(plan, taskId, (current) => ({
        ...current,
        status: "blocked",
        sameFingerprint,
        lastFingerprint: fingerprint,
        blockedReason: reason,
      })),
      blocked: true,
      reason,
      retryMode: null,
    };
  }

  const attempt = node.attempt + 1;
  return {
    plan: replaceNode(plan, taskId, (current) => ({
      ...current,
      status: "pending",
      attempt,
      sameFingerprint,
      lastFingerprint: fingerprint,
      blockedReason: null,
    })),
    blocked: false,
    reason: null,
    retryMode: retryModeFor(attempt),
  };
}

/** 各任务重试次数之和（attempt 首次=1，重试 = attempt-1）。 */
export function totalRetries(plan: ProjectPlan): number {
  return plan.nodes.reduce((sum, node) => sum + Math.max(0, node.attempt - 1), 0);
}

export function markVerified(plan: ProjectPlan, taskId: string): ProjectPlan {
  return replaceNode(plan, taskId, (node) => ({
    ...node,
    status: "verified",
    blockedReason: null,
    sameFingerprint: 0,
    lastFingerprint: null,
  }));
}

export interface CrashOutcome {
  plan: ProjectPlan;
  blocked: boolean;
  reason: string | null;
}

/**
 * 记一次崩溃中断（Q7）。
 *
 * **不消耗 attempt**：归因在宿主不在 worker，扣它的额度不公平。
 * 但单独计数并封顶——一个能让宿主反复崩的任务必须停下来，否则会无限重启整个 loop。
 */
export function recordCrash(plan: ProjectPlan, taskId: string): CrashOutcome {
  const node = nodeById(plan, taskId);
  if (!node) return { plan, blocked: false, reason: null };

  const crashes = node.crashes + 1;
  if (crashes > MAX_CRASHES) {
    const reason = `已让宿主崩溃 ${crashes} 次：任务本身会搞崩进程，必须人工介入`;
    return {
      plan: replaceNode(plan, taskId, (current) => ({
        ...current,
        status: "blocked",
        crashes,
        blockedReason: reason,
      })),
      blocked: true,
      reason,
    };
  }

  return {
    plan: replaceNode(plan, taskId, (current) => ({ ...current, status: "pending", crashes })),
    blocked: false,
    reason: null,
  };
}

export interface SplitOutcome {
  ok: boolean;
  plan: ProjectPlan;
  reason: string | null;
}

/**
 * 自动拆分：**只准拆一次**（Q8）。
 *
 * 拆分是唯一不降低标准的合法自动恢复（它把"做不到"变成"太大"）。允许无限自动降级
 * 拆分的系统，最终会拆到每个任务都只剩 `tsc --noEmit` 能过。
 *
 * 拆分必须重接依赖：原本依赖父节点的任务，现在要依赖**两个子节点都 verified**。
 * 不重接的话子节点永远不被需要，拆分就等于把这条线悄悄丢了。
 */
export function splitNode(
  plan: ProjectPlan,
  taskId: string,
  children: readonly { taskId: string }[],
): SplitOutcome {
  const parent = nodeById(plan, taskId);
  if (!parent) return { ok: false, plan, reason: `没有任务 ${taskId}` };
  if (parent.status !== "blocked") return { ok: false, plan, reason: `${taskId} 不是 blocked，不该拆` };
  if (parent.splitInto.length > 0) {
    return { ok: false, plan, reason: `${taskId} 已经拆过（${parent.splitInto.join(", ")}），只准拆一次` };
  }
  if (parent.splitFrom !== null) {
    return { ok: false, plan, reason: `${taskId} 是 ${parent.splitFrom} 拆出来的子任务，不许再拆` };
  }
  if (children.length !== 2) return { ok: false, plan, reason: "拆分必须正好产出两个子任务" };

  const existing = new Set(plan.nodes.map((node) => node.taskId));
  for (const child of children) {
    if (!ID_PATTERN.test(child.taskId)) return { ok: false, plan, reason: `子任务 id 非法：${child.taskId}` };
    if (existing.has(child.taskId)) {
      return { ok: false, plan, reason: `子任务 id 已存在：${child.taskId}` };
    }
  }
  if (children[0].taskId === children[1].taskId) {
    return { ok: false, plan, reason: "两个子任务用了同一个 id" };
  }

  const childIds = children.map((child) => child.taskId);
  const additions = children.map((child) =>
    newNode({ taskId: child.taskId, dependsOn: parent.dependsOn, splitFrom: taskId }),
  );

  const rewired = plan.nodes.map((node) => {
    if (node.taskId === taskId) {
      return { ...node, splitInto: childIds, blockedReason: null };
    }
    if (!node.dependsOn.includes(taskId)) return node;
    return {
      ...node,
      dependsOn: [...node.dependsOn.filter((dep) => dep !== taskId), ...childIds],
    };
  });

  return { ok: true, plan: { ...plan, nodes: [...rewired, ...additions] }, reason: null };
}
