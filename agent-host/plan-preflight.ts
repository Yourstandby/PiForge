/**
 * 计划预检 —— 开跑之前先把「这份计划根本跑不起来」的理由一次性说清。
 *
 * 现在的失败路径很糟：一份缺契约的计划会被 tick 一个个发现，第一个任务 block、
 * 下一个 block…… 到第 N 个 tick 才表现为一个不痛不痒的 `stalled`。人看到的是
 * 「死锁」，真实原因是「第 1 行就写错了」，中间白等了 N 个 tick。
 *
 * 所以这里把**能静态判定**的问题全部提前，一次列全：
 *   - 计划结构（空计划 / 版本 / 重复 id / 成环）—— 解析那一层已经挡了，这里只兜空计划
 *   - 每个待执行任务的契约：在不在、有没有 verify、verify 能不能自动跑
 *   - 项目级 integrationVerify 是否合规（这里是唯一允许 --full 的地方）
 *   - 谁已经被 blocked 却还有人依赖它（注定死锁，除非拆分解锁）
 *
 * 一个刻意的不做：不检查"任务是否太大/太小"。那是 planner 的判断，静态判不出来，
 * 硬塞一个行数阈值只会教人把阈值当目标。
 */
import {
  openNodes,
  readyNodes,
  type PlanNode,
  type ProjectPlan,
} from "./project-plan.ts";
import { loadTaskContract, type TaskContractSummary } from "./loop-driver.ts";
import { checkVerifyPolicy } from "./verify-policy.ts";

export type PreflightSeverity = "error" | "warning";

export interface PreflightIssue {
  code: string;
  severity: PreflightSeverity;
  taskId: string | null;
  message: string;
}

export interface PlanPreflightResult {
  /** 没有 error 级的 issue 才算能跑。warning 不挡。 */
  ok: boolean;
  issues: PreflightIssue[];
  /** 当前就能派的任务数，用来回答"从哪开始"。 */
  readyCount: number;
  /** 真正不可执行（pending/running）的任务数。 */
  openCount: number;
}

export interface PlanPreflightOptions {
  cwd: string;
  /** 契约读取注入点，便于单测。默认从 .pi/tasks/<id>/contract.json 读。 */
  loadContract?: (taskId: string) => TaskContractSummary;
}

function issue(
  code: string,
  message: string,
  options: { severity?: PreflightSeverity; taskId?: string | null } = {},
): PreflightIssue {
  return {
    code,
    severity: options.severity ?? "error",
    taskId: options.taskId ?? null,
    message,
  };
}

/** 每个待执行任务的契约是否真的能支撑一次派活。 */
function checkTaskContract(
  node: PlanNode,
  load: (taskId: string) => TaskContractSummary,
): PreflightIssue[] {
  const issues: PreflightIssue[] = [];
  const contract = load(node.taskId);

  if (!contract.ok) {
    issues.push(
      issue(contract.code, `任务 ${node.taskId} 没有可用的契约：${contract.reason}`, {
        taskId: node.taskId,
      }),
    );
    return issues;
  }

  const policy = checkVerifyPolicy(contract.commands, "task");
  for (const rejection of policy.rejections) {
    issues.push(
      issue(
        rejection.code,
        `任务 ${node.taskId} 的验收命令不能自动跑（${rejection.code}）：${rejection.command || "(空)"} —— ${rejection.reason}`,
        { taskId: node.taskId },
      ),
    );
  }

  if (!contract.brief.trim()) {
    issues.push(
      issue("E_BRIEF_EMPTY", `任务 ${node.taskId} 的契约里所有切片都没写 brief：worker 只能瞎猜`, {
        severity: "warning",
        taskId: node.taskId,
      }),
    );
  }

  return issues;
}

/**
 * 项目级验收命令：这里是唯一允许 `--full` 的地方（scope 传 integration）。
 * 声明了就必须合规 —— 声明一条 `npm run dev` 会让整个项目永远卡在最后一道闸门。
 */
function checkIntegrationVerify(plan: ProjectPlan): PreflightIssue[] {
  if (plan.integrationVerify.length === 0) return [];
  const policy = checkVerifyPolicy(plan.integrationVerify, "integration");
  return policy.rejections.map((rejection) =>
    issue(
      rejection.code,
      `integrationVerify 命令不能自动跑（${rejection.code}）：${rejection.command || "(空)"} —— ${rejection.reason}`,
    ),
  );
}

/**
 * 已经 blocked 的任务，还有人依赖它 -> 那些依赖永远等不到。
 * 只报 warning：拆分能解锁，所以它不是"一定跑不起来"。
 */
function checkBlockedDependencies(plan: ProjectPlan): PreflightIssue[] {
  const blocked = new Set(
    plan.nodes.filter((node) => node.status === "blocked" && node.splitInto.length === 0).map((node) => node.taskId),
  );
  if (blocked.size === 0) return [];

  const issues: PreflightIssue[] = [];
  for (const node of openNodes(plan)) {
    const hit = node.dependsOn.filter((dep) => blocked.has(dep));
    if (hit.length === 0) continue;
    issues.push(
      issue(
        "W_BLOCKED_DEPENDENCY",
        `任务 ${node.taskId} 依赖了 blocked 的 ${hit.join(", ")}：要么拆分解锁，要么永远等不到`,
        { severity: "warning", taskId: node.taskId },
      ),
    );
  }
  return issues;
}

export function preflightPlan(plan: ProjectPlan, options: PlanPreflightOptions): PlanPreflightResult {
  const load = options.loadContract ?? ((taskId: string) => loadTaskContract(options.cwd, taskId));
  const issues: PreflightIssue[] = [];

  const open = openNodes(plan);
  if (plan.nodes.length === 0) {
    issues.push(issue("E_PLAN_EMPTY", "计划里一个任务都没有：loop 会立刻判 complete 然后什么都不做"));
  } else if (open.length === 0) {
    issues.push(
      issue("E_NOTHING_TO_DO", "所有任务都已终结：再跑一次也是立刻 complete，没必要开 loop", {
        severity: "warning",
      }),
    );
  }

  for (const node of open) {
    issues.push(...checkTaskContract(node, load));
  }

  issues.push(...checkIntegrationVerify(plan));
  issues.push(...checkBlockedDependencies(plan));

  return {
    ok: issues.every((item) => item.severity !== "error"),
    issues,
    readyCount: readyNodes(plan).length,
    openCount: open.length,
  };
}

/** 给人/给模型看的一段话。没有 issue 时返回空串。 */
export function formatPreflight(result: PlanPreflightResult): string {
  if (result.issues.length === 0) return "";
  const lines = result.issues.map(
    (item) => `[${item.severity === "error" ? "错误" : "注意"}] ${item.code} ${item.message}`,
  );
  return [
    `计划预检：${result.issues.filter((i) => i.severity === "error").length} 个错误、${
      result.issues.filter((i) => i.severity === "warning").length
    } 个提醒（${result.readyCount}/${result.openCount} 个任务可派）`,
    ...lines,
  ].join("\n");
}
