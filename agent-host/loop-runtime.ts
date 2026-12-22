/**
 * loop 在 Host 里的接线：把 `createLoopDispatch` 的抽象依赖换成真 orchestrator。
 *
 * 这里的取舍值得说清楚：
 *
 * - **spawn / wait 接真实现**。`spawnOrchestratorTask` 已经有契约闸门和分支名解析，
 *   `waitForOrchestratorTask` 刚补上，两者拼起来就是一次真派活。
 * - **merge 接上了，但绕了一层**。`mergeOrchestratorBranch` 只会"合进 repoRoot
 *   当前所在的分支"，所以不能拿主 checkout 当 repoRoot。真正的合流在
 *   `integration/<taskId>` 的**独立工作树**里做（`integration-branch.ts`），
 *   主 checkout 的 HEAD 全程不动 —— 这条性质由 integration-branch 的真 git 测试钉住。
 * - **tokensUsed 走 worker 回传的 usage**（input+cacheRead+output），由 `usageOf` 映射成
 *   dispatch 记账字段；没回传就不记（不返回 0，否则预算永远不耗）。
 * - **repoRoot 就是 options.cwd**。cwd 是仓库子目录时要先 `resolveGitRoot`，
 *   这里没做（loop 的入口约定是从仓库根跑）。
 */
import type { OrchestratorTaskView } from "../contract/domains/orchestrator.ts";
import { ensureIntegrationWorktree, mergeWorkerIntoIntegration, type GitLike } from "./integration-branch.ts";
import { runVerify, type CommandRunner, type VerifyRunResult } from "./verify-runner.ts";
import { spawnOrchestratorTask, waitForOrchestratorTask } from "./orchestrator.ts";
import { createLoopDispatch, type LoopDispatchDeps, type WorkerHandleResult } from "./loop-dispatch.ts";

/**
 * 把一个 worker 快照映射成 dispatch 结果 —— 纯函数，可以脱离进程单测。
 *
 * 关键区分只有一条：**"活没干对" 和 "宿主崩了" 是两件事**。
 * 前者要扣 attempt（它该更努力），后者不扣（归因在宿主，见 Q7）。
 */
/**
 * 把 worker 用量翻成 dispatch 的记账字段。
 *
 * token 记 input + cacheRead + output：这三个都真的算进上下文成本，
 * 只记 output 会把一次 100k 缓存的展开记成几百 token，预算永远耗不完。
 * 没回传就返回空对象，**不返回 0** —— 0 会让预算永远不耗，比没有更糟。
 */
export function usageOf(view: OrchestratorTaskView): Pick<WorkerHandleResult, "tokensUsed" | "usdSpent"> {
  const usage = view.usage;
  if (!usage) return {};
  const tokens = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.output ?? 0);
  return {
    ...(tokens > 0 ? { tokensUsed: tokens } : {}),
    ...((usage.cost ?? 0) > 0 ? { usdSpent: usage.cost } : {}),
  };
}

export function toWorkerHandleResult(view: OrchestratorTaskView | null): WorkerHandleResult {
  if (!view) {
    // 记录被 prune 或从未存在：只能当一次普通失败重派。
    // 不标 crashed —— 那会走"不扣 attempt"的分支，等于给一个来历不明的消失开绿灯。
    return { ok: false, error: "worker 记录消失（被回收或从未创建），按一次失败重派" };
  }

  switch (view.status) {
    case "exited":
      // 注意：这只表示"worker 正常交接了"，不代表活干对了。verify 才决定完成。
      return { ok: true, ...usageOf(view) };
    case "crashed":
      // 崩了也要报用量：token 已经花出去了，不记就等于预算永远耗不完。
      return { ok: false, crashed: true, error: view.error ?? "worker 进程崩溃", ...usageOf(view) };
    case "stopped":
    case "stopping":
      return { ok: false, error: view.error ?? "worker 被停止", ...usageOf(view) };
    default:
      // starting / running：多半是 wait 超时把当前快照交回来了。
      // 不标 crashed —— worker 可能还活着，杀它是另一回事（fail-closed）。
      return { ok: false, error: `worker 超时仍未结束（status=${view.status}）` };
  }
}

export interface OrchestratorDispatchOptions {
  /** 仓库根。合流的目标工作树也从这里派生。 */
  cwd: string;
  parentSessionId: string;
  waitTimeoutMs?: number;
  /** integration 工作树的根，默认 ~/.pi/integration-worktrees。 */
  integrationRoot?: string;
  /**
   * integration 分支的归属 id。**应该是 plan.projectId，不是 taskId。**
   *
   * Q8 当时说的是"合到 integration/<taskId>"，但项目级验收（Q2 的 integrationVerify）
   * 需要**一个**能代表"整个项目合起来"的工作树。一个项目多个任务时，按 taskId 分会
   * 得到三棵互不相干的 integration 树，项目级闸门就没有地方可跑。所以这里按项目归。
   */
  projectId?: string;
  /** 关掉合流：活留在 worker 分支上（dry-run / 调试）。 */
  skipMerge?: boolean;
  /** 传给 runner 的额外选项（测试注入点）。 */
  deps?: Partial<LoopDispatchDeps>;
  onEvent?: LoopDispatchDeps["onEvent"];
}

export interface IntegrationVerifyOptions {
  cwd: string;
  projectId?: string;
  integrationRoot?: string;
  git?: GitLike;
  run?: CommandRunner;
  timeoutMs?: number;
}

/**
 * 项目级验收：在 integration 工作树里跑全量命令。
 *
 * 为什么不直接在主 checkout 跑：那会在用户正在干活的工作区里跑全量，还可能因为
 * 未提交改动得到假的失败。integration 工作树是"已验证代码的可运行快照"，跑全量
 * 只该在它上面跑。
 */
export function createIntegrationVerify(
  options: IntegrationVerifyOptions,
): (commands: readonly string[]) => Promise<VerifyRunResult> {
  return async (commands) => {
    const worktree = await ensureIntegrationWorktree({
      repoRoot: options.cwd,
      taskId: options.projectId ?? "project",
      ...(options.integrationRoot ? { root: options.integrationRoot } : {}),
      ...(options.git ? { git: options.git } : {}),
    });
    if (!worktree.ok || !worktree.cwd) {
      return {
        ok: false,
        outcomes: [],
        fingerprint: "",
        rejected: {
          command: "",
          code: worktree.code ?? "E_NO_INTEGRATION_WORKTREE",
          reason: worktree.reason ?? "拿不到 integration 工作树",
        },
      };
    }
    return runVerify(commands, {
      cwd: worktree.cwd,
      scope: "integration",
      ...(options.run ? { run: options.run } : {}),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    });
  };
}

/**
 * 真 dispatch：spawn 一个 worker、等它结束、把快照翻译成 dispatch 结果。
 *
 * **注意：这里只返回 dispatch 函数。** 项目级验收是 `runLoop` 的依赖、不是 dispatch
 * 的依赖，调用方要自己把 `createIntegrationVerify(options)` 一起传给 `runLoop`：
 *
 * ```
 * const options = { cwd, parentSessionId, projectId: plan.projectId };
 * await runLoop({ cwd, dispatch: createOrchestratorDispatch(options), integrationVerify: createIntegrationVerify(options) });
 * ```
 *
 * 两个入口共用同一份 options，integration 工作树才会是同一棵。
 */
export function createOrchestratorDispatch(options: OrchestratorDispatchOptions) {
  /** worker id -> 分支名。合流那一步只拿到 workerId，得靠这里换回分支。 */
  const branches = new Map<string, string | null>();

  const spawn: LoopDispatchDeps["spawn"] = async (input) => {
    const view = await spawnOrchestratorTask({
      cwd: options.cwd,
      task: input.task,
      taskId: input.taskId,
      parentSessionId: options.parentSessionId,
      // 能力契约/缺口补出来的 bash 权限，必须真的传到 spawn 上，否则账本只是纸面。
      ...(input.allowBash ? { allowBash: true } : {}),
    });
    branches.set(view.id, view.branchName ?? null);
    return { workerId: view.id, cwd: view.cwd, branchName: view.branchName };
  };

  const merge: LoopDispatchDeps["merge"] = async ({ workerId, taskId }) => {
    const workerBranch = branches.get(workerId) ?? null;
    if (!workerBranch) {
      return { ok: false, reason: `worker ${workerId} 没有分支名，不知道合什么` };
    }
    const result = await mergeWorkerIntoIntegration({
      repoRoot: options.cwd,
      taskId: options.projectId ?? taskId,
      workerBranch,
      ...(options.integrationRoot ? { root: options.integrationRoot } : {}),
    });
    return result.ok
      ? { ok: true }
      : { ok: false, reason: `[${result.code ?? "E_MERGE"}] ${result.reason ?? "合流失败"}` };
  };

  const wait: LoopDispatchDeps["wait"] = async (workerId) => {
    const view = await waitForOrchestratorTask(workerId, {
      ...(options.waitTimeoutMs === undefined ? {} : { timeoutMs: options.waitTimeoutMs }),
    });
    return toWorkerHandleResult(view);
  };

  return createLoopDispatch({
    cwd: options.cwd,
    parentSessionId: options.parentSessionId,
    spawn,
    wait,
    ...(options.skipMerge ? {} : { merge }),
    ...(options.onEvent ? { onEvent: options.onEvent } : {}),
    ...options.deps,
  });
}
