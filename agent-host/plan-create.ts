/**
 * 把一次"需求拆解"落成计划文件 —— 机械的那一半。
 *
 * 拆解是判断（模型做），落盘与校验是机械（这里做）。混在一起的后果很具体：
 * 模型直接写 JSON 会漏 dependsOn 环、会写重名 id、会忘 verify、会把两条并行任务
 * 指向同一批文件 —— 每一条都要等到 tick 里才炸，而且报出来的错跟真实原因隔了三层。
 *
 * 三条硬规矩：
 *   1. **落盘前必须过 parseProjectPlan**：不另写一套校验，直接复用读回来那条路径。
 *      写得进去读不出来，是最难查的一类 bug。
 *   2. **不写 `.pi/tasks/active.json`**。那是共享指针（契约闸门按它反查归属），
 *      写它等于静默改变别的会话的闸门行为。这个工具只写 project.json 与各任务契约。
 *   3. **已存在就拒绝**，除非显式 overwrite。计划是 loop 的唯一事实源，覆盖一份正在
 *      跑的计划等于把它的历史抹掉，而没有任何提示。
 */
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  emptyPlan,
  newNode,
  parseProjectPlan,
  projectPlanPath,
  saveProjectPlan,
  type PlanError,
  type ProjectPlan,
} from "./project-plan.ts";
import { pathsOverlap } from "./task-contract-gate.ts";
import { checkVerifyPolicy } from "./verify-policy.ts";

export interface PlanTaskSpec {
  taskId: string;
  /** 自包含 brief：worker 看不到这段对话。 */
  brief: string;
  /** 这个任务声明拥有的路径。 */
  paths: string[];
  /** 机器验收命令，必须能自动跑（白名单）。 */
  verify: string[];
  dependsOn?: string[];
}

export interface PlanCreateInput {
  projectId: string;
  requirement: string;
  tasks: PlanTaskSpec[];
  integrationVerify?: string[];
  tokenCap?: number;
  usdCap?: number;
}

export interface PlanCreateIssue {
  code: string;
  message: string;
  taskId?: string;
}

export interface PlanCreateValidation {
  ok: boolean;
  issues: PlanCreateIssue[];
}

/** 显式依赖闭包：a 依赖 b 则 b 可达。用来判断两个任务会不会同时跑。 */
function reachableFrom(taskId: string, dependsOnOf: Map<string, string[]>): Set<string> {
  const seen = new Set<string>();
  const stack = [...(dependsOnOf.get(taskId) ?? [])];
  while (stack.length > 0) {
    const next = stack.pop() as string;
    if (seen.has(next)) continue;
    seen.add(next);
    for (const dep of dependsOnOf.get(next) ?? []) stack.push(dep);
  }
  return seen;
}

/**
 * 校验一份拆解。
 *
 * 除了结构（复用 parseProjectPlan），这里只多加两类**静态可判**的检查：
 *   - 不在同一条依赖链上的两个任务声明了相交路径 —— 它们可能同时干活，合流必冲突；
 *   - 验收命令不在白名单 —— 一条 npm run dev 会让任务永远 blocked。
 */
export function validatePlanCreate(input: PlanCreateInput, now: number = Date.now()): PlanCreateValidation {
  const issues: PlanCreateIssue[] = [];

  if (input.tasks.length === 0) {
    issues.push({ code: "E_NO_TASKS", message: "拆解里一个任务都没有" });
  }

  const seen = new Set<string>();
  for (const task of input.tasks) {
    if (seen.has(task.taskId)) {
      issues.push({ code: "E_TASK_DUP", taskId: task.taskId, message: `任务 id 重复：${task.taskId}` });
    }
    seen.add(task.taskId);

    if (task.paths.length === 0) {
      issues.push({
        code: "E_PATHS_EMPTY",
        taskId: task.taskId,
        message: `任务 ${task.taskId} 没声明 paths：越界检查会失效`,
      });
    }

    const policy = checkVerifyPolicy(task.verify, "task");
    for (const rejection of policy.rejections) {
      issues.push({
        code: rejection.code,
        taskId: task.taskId,
        message: `任务 ${task.taskId} 的验收命令不能自动跑：${rejection.command || "(空)"} —— ${rejection.reason}`,
      });
    }

    if (!task.brief.trim()) {
      issues.push({
        code: "E_BRIEF_EMPTY",
        taskId: task.taskId,
        message: `任务 ${task.taskId} 没写 brief：worker 只能瞎猜`,
      });
    }
  }

  if (input.integrationVerify && input.integrationVerify.length > 0) {
    const policy = checkVerifyPolicy(input.integrationVerify, "integration");
    for (const rejection of policy.rejections) {
      issues.push({
        code: rejection.code,
        message: `integrationVerify 不能自动跑：${rejection.command || "(空)"} —— ${rejection.reason}`,
      });
    }
  }

  // 并发路径冲突：只有在两条任务之间**没有任何依赖关系**时才是问题
  // （有依赖就是串行，同一批文件先后改完全正常）。
  const dependsOnOf = new Map(input.tasks.map((task) => [task.taskId, task.dependsOn ?? []]));
  for (let i = 0; i < input.tasks.length; i += 1) {
    for (let j = i + 1; j < input.tasks.length; j += 1) {
      const left = input.tasks[i] as PlanTaskSpec;
      const right = input.tasks[j] as PlanTaskSpec;
      const ordered =
        reachableFrom(left.taskId, dependsOnOf).has(right.taskId) ||
        reachableFrom(right.taskId, dependsOnOf).has(left.taskId);
      if (ordered) continue;
      const clash = left.paths.find((a) => right.paths.some((b) => pathsOverlap(a, b)));
      if (clash) {
        issues.push({
          code: "E_PATHS_CONCURRENT_OVERLAP",
          taskId: left.taskId,
          message:
            `任务 ${left.taskId} 与 ${right.taskId} 没有依赖关系，却都声明了 ${clash}：` +
            "它们会同时改同一批文件，合流必冲突。要么加 dependsOn 串行，要么重新切分。",
        });
      }
    }
  }

  // 结构校验复用读回来的那条路径：写得进去读不出来是最难查的一类 bug。
  if (issues.length === 0) {
    const built = buildPlanFromSpec(input, now);
    const parsed = parseProjectPlan(JSON.parse(JSON.stringify(built)));
    if (!parsed.ok) {
      for (const error of parsed.errors as PlanError[]) {
        issues.push({ code: error.code, message: error.message, ...(error.nodeId ? { taskId: error.nodeId } : {}) });
      }
    }
  }

  return { ok: issues.length === 0, issues };
}

export function buildPlanFromSpec(input: PlanCreateInput, now: number = Date.now()): ProjectPlan {
  const plan = emptyPlan({
    projectId: input.projectId,
    requirement: input.requirement,
    now,
  });
  return {
    ...plan,
    nodes: input.tasks.map((task) =>
      newNode({ taskId: task.taskId, dependsOn: task.dependsOn ?? [] }),
    ),
    integrationVerify: [...(input.integrationVerify ?? [])],
    ...(input.tokenCap === undefined ? {} : { tokenCap: input.tokenCap }),
    ...(input.usdCap === undefined ? {} : { usdCap: input.usdCap }),
  };
}

/** 一个任务 = 一份契约 = 一个切片。slices 再往下拆是 planner 的事，这里不猜。 */
export function buildContractForTask(input: PlanCreateInput, task: PlanTaskSpec) {
  return {
    version: 1,
    taskId: task.taskId,
    requirement: input.requirement,
    slices: [
      {
        id: "w1",
        paths: [...task.paths],
        verify: [...task.verify],
        brief: task.brief,
        dependsOn: [],
      },
    ],
    assumptions: [],
  };
}

export interface PlanWriteResult {
  ok: boolean;
  issues: PlanCreateIssue[];
  written: string[];
}

function writeAtomic(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(temp, file);
}

export function contractPathFor(cwd: string, taskId: string): string {
  return join(cwd, ".pi", "tasks", taskId, "contract.json");
}

/**
 * 校验 + 落盘。默认拒绝覆盖已有计划。
 *
 * 顺序刻意是"先全量校验，再写第一个文件"：写到一半被校验打断，会留下一份
 * project.json 与几份契约不匹配的中间状态，比什么都不写难收拾得多。
 */
export function writePlanBundle(
  cwd: string,
  input: PlanCreateInput,
  options: { overwrite?: boolean; now?: number } = {},
): PlanWriteResult {
  const validation = validatePlanCreate(input, options.now);
  if (!validation.ok) return { ok: false, issues: validation.issues, written: [] };

  const planFile = projectPlanPath(cwd);
  if (existsSync(planFile) && options.overwrite !== true) {
    return {
      ok: false,
      issues: [
        {
          code: "E_PLAN_EXISTS",
          message: "已经有一份 .pi/project.json。覆盖一份可能正在跑的计划会抹掉它的历史；确认要覆盖才传 overwrite",
        },
      ],
      written: [],
    };
  }

  const plan = buildPlanFromSpec(input, options.now);
  const written: string[] = [];

  for (const task of input.tasks) {
    const file = contractPathFor(cwd, task.taskId);
    writeAtomic(file, buildContractForTask(input, task));
    written.push(file);
  }

  saveProjectPlan(cwd, plan, options.now);
  written.push(planFile);

  return { ok: true, issues: [], written };
}
