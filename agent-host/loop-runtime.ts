/**
 * loop 在 Host 里的接线：把 `createLoopDispatch` 的抽象依赖换成真 orchestrator。
 *
 * 这里的取舍值得说清楚：
 *
 * - **spawn / wait 接真实现**。`spawnOrchestratorTask` 已经有契约闸门和分支名解析，
 *   `waitForOrchestratorTask` 刚补上，两者拼起来就是一次真派活。
 * - **merge 先不接**。`mergeOrchestratorBranch` 现在的语义是"合进 repoRoot 当前
 *   所在的分支"，**不接受目标分支**。直接接上来就成了"合进主 checkout"，与
 *   Q8 定的「合到 integration/<taskId>，绝不碰主 checkout」正相反 —— 所以宁可先
 *   留空让它报错，也不做一件违反设计的事。要接得先给那个函数加 `targetBranch`。
 * - **tokensUsed 拿不到**。worker 的用量没有经 JSON-lines 回传，所以这里返回
 *   undefined。意味着 `tokenCap` 目前**不会触发** —— 这是已知缺口，别把它当已实现。
 */
import type { OrchestratorTaskView } from "../contract/domains/orchestrator.ts";
import { spawnOrchestratorTask, waitForOrchestratorTask } from "./orchestrator.ts";
import { createLoopDispatch, type LoopDispatchDeps, type WorkerHandleResult } from "./loop-dispatch.ts";

/**
 * 把一个 worker 快照映射成 dispatch 结果 —— 纯函数，可以脱离进程单测。
 *
 * 关键区分只有一条：**"活没干对" 和 "宿主崩了" 是两件事**。
 * 前者要扣 attempt（它该更努力），后者不扣（归因在宿主，见 Q7）。
 */
export function toWorkerHandleResult(view: OrchestratorTaskView | null): WorkerHandleResult {
  if (!view) {
    // 记录被 prune 或从未存在：只能当一次普通失败重派。
    // 不标 crashed —— 那会走"不扣 attempt"的分支，等于给一个来历不明的消失开绿灯。
    return { ok: false, error: "worker 记录消失（被回收或从未创建），按一次失败重派" };
  }

  switch (view.status) {
    case "exited":
      // 注意：这只表示"worker 正常交接了"，不代表活干对了。verify 才决定完成。
      return { ok: true };
    case "crashed":
      return { ok: false, crashed: true, error: view.error ?? "worker 进程崩溃" };
    case "stopped":
    case "stopping":
      return { ok: false, error: view.error ?? "worker 被停止" };
    default:
      // starting / running：多半是 wait 超时把当前快照交回来了。
      // 不标 crashed —— worker 可能还活着，杀它是另一回事（fail-closed）。
      return { ok: false, error: `worker 超时仍未结束（status=${view.status}）` };
  }
}

export interface OrchestratorDispatchOptions {
  cwd: string;
  parentSessionId: string;
  waitTimeoutMs?: number;
  /** 传给 runner 的额外选项（测试注入点）。 */
  deps?: Partial<LoopDispatchDeps>;
  onEvent?: LoopDispatchDeps["onEvent"];
}

/**
 * 真 dispatch：spawn 一个 worker、等它结束、把快照翻译成 dispatch 结果。
 *
 * 不带 merge：见文件头的说明。
 */
export function createOrchestratorDispatch(options: OrchestratorDispatchOptions) {
  const spawn: LoopDispatchDeps["spawn"] = async (input) => {
    const view = await spawnOrchestratorTask({
      cwd: options.cwd,
      task: input.task,
      taskId: input.taskId,
      parentSessionId: options.parentSessionId,
    });
    return { workerId: view.id, cwd: view.cwd, branchName: view.branchName };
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
    ...(options.onEvent ? { onEvent: options.onEvent } : {}),
    ...options.deps,
  });
}
