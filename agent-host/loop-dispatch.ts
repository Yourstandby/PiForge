/**
 * `runLoop` 的 dispatch 真实现：把一次派活接到 orchestrator worker 上。
 *
 * 职责边界很窄，也很关键：
 *   - 它**不判定完成**。worker 说自己干完了不算数（Q1），verify 在 loop-driver 里跑。
 *   - 它负责把"前几次为什么失败"变成 worker 能读懂的任务文本（worker-task-text）。
 *   - 换脑之前先把旧进度打成 `wip/<taskId>/attempt-N`：不为恢复，为事后能回答
 *     "它到底哪一步开始跑偏的"。
 *
 * 所有 IO 都是注入的，所以整条路径可以用假 worker 跑单测 —— 真起子进程的版本
 * 留给 Host 接线，这里只保证"给定这些原件，派活的语义是对的"。
 */
import { loadTaskContract, type DispatchContext, type DispatchResult, type TaskContractSummary } from "./loop-driver.ts";
import type { PlanNode } from "./project-plan.ts";
import { buildWorkerTaskText } from "./worker-task-text.ts";
import { describeCapabilities } from "./capability-contract.ts";

export interface SpawnedWorker {
  workerId: string;
  cwd?: string | null;
  branchName?: string | null;
}

export interface WorkerHandleResult {
  /** worker 有没有正常交接。**不是**"活干对了"。 */
  ok: boolean;
  /** 宿主进程崩了：归因不在 worker，不扣 attempt。 */
  crashed?: boolean;
  tokensUsed?: number;
  usdSpent?: number;
  error?: string;
  filesChanged?: string[];
  branchName?: string | null;
}

export interface LoopDispatchEvent {
  type: "spawned" | "finished" | "wip-preserved" | "merge-failed";
  taskId: string;
  workerId?: string;
  detail?: string;
}

export interface LoopDispatchDeps {
  /** 能力账本（可选）：派活时把 tools/mcp 声明写进任务文本，并据此申请 bash。 */
  cwd: string;
  parentSessionId: string;
  /** 起一个 worker。真实现 = spawnOrchestratorTask。 */
  spawn: (input: {
    taskId: string;
    task: string;
    attempt: number;
    splitFrom: string | null;
    /** 契约/缺口声明了 bash，才申请命令执行权限。 */
    allowBash?: boolean;
  }) => Promise<SpawnedWorker>;
  /** 等它结束。真实现 = waitForOrchestratorTask。 */
  wait: (workerId: string) => Promise<WorkerHandleResult>;
  /** 换脑前把旧进度打成取证分支；返回分支名，打不出来返回 null 也不要紧。 */
  preserveWip?: (input: { taskId: string; attempt: number }) => Promise<string | null>;
  /** 合流到 integration/<taskId>。不给就不合流（调试或 dry-run）。 */
  merge?: (input: { workerId: string; taskId: string }) => Promise<{ ok: boolean; reason?: string }>;
  /** 契约摘要。默认从 .pi/tasks/<id>/contract.json 读。 */
  loadContract?: (taskId: string) => Promise<TaskContractSummary>;
  tailChars?: number;
  onEvent?: (event: LoopDispatchEvent) => void;
}

/**
 * 组装 dispatch。
 *
 * 注意 `attempt` 的来源：节点上的 attempt 在首次派活时是 0，这次要跑的是第 1 次，
 * 所以统一 `Math.max(1, node.attempt)`。写错一处，"第 0 次失败"这种话就会被塞进 prompt。
 */
export function createLoopDispatch(
  deps: LoopDispatchDeps,
): (node: PlanNode, context: DispatchContext) => Promise<DispatchResult> {
  const loadContract = deps.loadContract ?? (async (taskId: string) => loadTaskContract(deps.cwd, taskId));

  return async (node, context) => {
    const attempt = Math.max(1, node.attempt);
    void deps.parentSessionId;

    const contract = await loadContract(node.taskId);
    if (!contract.ok) {
      // 不 spawn：没有 brief 也没有判据，起了 worker 也只能瞎猜。
      return { ok: false, error: `契约不可用（${contract.code}）：${contract.reason}` };
    }

    let wipBranch: string | null = null;
    if (context.retryMode === "fresh-session" && deps.preserveWip) {
      try {
        wipBranch = await deps.preserveWip({ taskId: node.taskId, attempt });
        if (wipBranch) {
          deps.onEvent?.({ type: "wip-preserved", taskId: node.taskId, detail: wipBranch });
        }
      } catch {
        // 取证分支打不出来不该挡住重派 —— 它本来就是"事后能查"，不是主路径。
        wipBranch = null;
      }
    }

    /**
     * 能力声明写进派活文本：worker 要知道自己这次被授权了什么（缺能力时才知道
     * 该要什么，而不是硬凑一个结论）。能力来源是 loop-driver 的账本 —— 契约 needs
     * 加历史缺口补齐的并集。
     */
    const capabilities = context.capabilities ?? { tools: [], mcp: [], skills: [] };
    const capabilityLine = describeCapabilities(capabilities);
    const task = buildWorkerTaskText({
      brief: (contract.brief || `完成任务 ${node.taskId}`) + "\n\nCapabilities: " + capabilityLine,
      taskId: node.taskId,
      attempt,
      retryMode: context.retryMode,
      failures: context.failures,
      verifyCommands: contract.commands,
      wipBranch,
      splitFrom: node.splitFrom,
      ...(context.feedback && context.feedback.length > 0 ? { feedback: context.feedback } : {}),
      ...(context.knowledge && context.knowledge.length > 0 ? { knowledge: context.knowledge } : {}),
      ...(context.skills && context.skills.length > 0 ? { skills: context.skills } : {}),
      ...(deps.tailChars === undefined ? {} : { maxTailChars: deps.tailChars }),
    });

    let spawned: SpawnedWorker;
    try {
      spawned = await deps.spawn({
        taskId: node.taskId,
        task,
        attempt,
        splitFrom: node.splitFrom,
        // 缺 bash 是整个 loop 里最常见的能力缺口：由契约/缺口反推，不让模型自述。
        allowBash: capabilities.tools.includes("bash"),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, error: `worker 起不来：${message}` };
    }
    deps.onEvent?.({ type: "spawned", taskId: node.taskId, workerId: spawned.workerId });

    let finished: WorkerHandleResult;
    try {
      finished = await deps.wait(spawned.workerId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, error: `等 worker 失败：${message}` };
    }

    deps.onEvent?.({
      type: "finished",
      taskId: node.taskId,
      workerId: spawned.workerId,
      detail: finished.ok ? "ok" : (finished.error ?? "failed"),
    });

    const usage = {
      ...(finished.tokensUsed === undefined ? {} : { tokensUsed: finished.tokensUsed }),
      ...(finished.usdSpent === undefined ? {} : { usdSpent: finished.usdSpent }),
    };

    if (finished.crashed) {
      return { ok: false, crashed: true, error: finished.error ?? "worker 进程崩溃", ...usage };
    }

    if (!finished.ok) {
      return { ok: false, error: finished.error ?? "worker 报告失败", ...usage };
    }

    if (deps.merge) {
      const merged = await deps.merge({ workerId: spawned.workerId, taskId: node.taskId });
      if (!merged.ok) {
        deps.onEvent?.({
          type: "merge-failed",
          taskId: node.taskId,
          workerId: spawned.workerId,
          detail: merged.reason,
        });
        return { ok: false, error: `合流失败：${merged.reason ?? "未知原因"}`, ...usage };
      }
    }

    // 到这里的 "ok" 只表示"worker 交接完成、且分支合进了 integration"。
    // 活干对没干对，由 loop-driver 跑 verify 决定。
    return { ok: true, ...usage };
  };
}
