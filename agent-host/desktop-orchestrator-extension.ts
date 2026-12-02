/**
 * Inline extension: process-isolated orchestration workers (module 3).
 *
 * The main agent can split a task across independent Git worktrees. Each
 * worker is a separate OS process, so a crash or runaway tool cannot take
 * down the Host or another worker.
 */
import { Type } from "typebox";
import { registerDomainAction } from "./domain-tools.ts";
import type {
  ExtensionAPI,
  ExtensionFactory,
  InlineExtension,
} from "./sdk-adapter.ts";
import {
  listOrchestratorTasks,
  matchesWorkerId,
  mergeBackOrchestratorTask,
  spawnOrchestratorTask,
  OrchestratorError,
} from "./orchestrator.ts";
import type { MergeBackResult } from "./orchestrator-merge.ts";
import { checkTaskContractGate } from "./task-contract-gate.ts";

export const ORCHESTRATOR_SPAWN_TOOL = "orchestrator_spawn";
export const ORCHESTRATOR_STATUS_TOOL = "orchestrator_status";
export const ORCHESTRATOR_MERGE_TOOL = "orchestrator_merge_back";

/**
 * 本扩展登记的全部 domain action。改这里必须同步 lib/domain-tools.ts 的
 * DOMAIN_ROUTES.orchestrator —— 少一条会让 registerDomainAction 抛错，
 * 连带整域工具在运行时全部消失（回归用例锁住）。
 */
export const ORCHESTRATOR_ACTIONS = ["spawn", "status", "merge"] as const;

const SpawnParams = Type.Object({
  task: Type.String({
    description: "Complete, self-contained task for the worker. Include paths, acceptance criteria, and the required verification.",
  }),
  name: Type.Optional(Type.String({ description: "Short human-readable worker name (e.g. auth-refactor)." })),
  taskId: Type.Optional(Type.String({
    description:
      "Task contract id. When set, .pi/tasks/<taskId>/contract.json must exist and pass the gate (disjoint paths, verify commands, no fatal assumptions, no cross-slice references) or the spawn is refused.",
  })),
  targetCwd: Type.Optional(Type.String({ description: "Optional absolute worktree path. Defaults to a Host-owned scratch worktree." })),
  branchName: Type.Optional(Type.String({ description: "Optional Git branch for the isolated worktree." })),
  allowBash: Type.Optional(Type.Boolean({
    description:
      "Grant the worker shell execution. Off by default: a worktree is only a working directory, not a sandbox, so bash can write outside it. Enable only when the task genuinely needs to run commands.",
  })),
});

const MergeParams = Type.Object({
  id: Type.String({ description: "Worker id from orchestrator_spawn or orchestrator_status." }),
});

const StatusParams = Type.Object({
  /** worker 的 id 或 name 都可以；两边都认。 */
  id: Type.Optional(Type.String({ description: "Only return this worker id." })),
});

function summary(task: { name: string; status: string; cwd: string; branchName: string | null; output: string; verified: boolean; filesChanged: string[]; repoRoot?: string | null }): string {
  return [
    `Worker ${task.name} (${task.status})`,
    `Worktree: ${task.cwd}`,
    task.branchName ? `Branch: ${task.branchName}` : "",
    `Verified: ${task.verified ? "yes" : "no"}`,
    task.filesChanged.length ? `Changed files: ${task.filesChanged.join(", ")}` : "",
    task.output ? `Report:\n${task.output}` : "No report yet.",
    mergeBackHint(task) ?? "",
  ].filter(Boolean).join("\n");
}

/**
 * worker 的结果怎么回到主干：只给命令，不代跑。
 *
 * worktree 隔离的代价是「成果留在另一个目录里」：主干会话看不到、也 merge 不了
 * 自己不知道存在的东西。这里把三条只读命令 + 一条写操作命令摆出来，让模型
 * （或用户）自己判断合不合、怎么合。故意不自动 merge：脏工作区、冲突策略、
 * 是否 squash 都应由人决定，工具只负责把事实和命令备好。
 */
export function mergeBackHint(task: {
  repoRoot?: string | null;
  cwd: string;
  branchName: string | null;
  status: string;
}): string | null {
  if (!task.branchName || !task.repoRoot) return null;
  const quoting = (value: string) => (/\s/.test(value) ? `"${value}"` : value);
  const repo = quoting(task.repoRoot);
  const worktree = quoting(task.cwd);
  const branch = quoting(task.branchName);
  const lines = [
    `Merge back (after the worker finishes):`,
    `  git -C ${repo} log --oneline ${branch} --not HEAD   # what it committed`,
    `  git -C ${repo} diff HEAD...${branch} --stat         # files it touched`,
    `  git -C ${repo} merge --no-ff ${branch}              # or cherry-pick individual commits`,
    `  git -C ${worktree} diff                            # work it never committed stays only here`,
  ];
  if (task.status === "running" || task.status === "starting") {
    lines[0] = `Merge back (commands are safe to run after it finishes; it is still ${task.status}):`;
  }
  return lines.join("\n");
}

export interface DesktopOrchestratorOptions {
  /**
   * 任务契约闸门开关（设置项 taskContractGateEnabled）。
   * 返回 undefined 时回落到环境变量 PIFORGE_TASK_CONTRACT_GATE（逃生口，测试用）。
   */
  isContractGateEnabled?: () => boolean;
}

export function createDesktopOrchestratorFactory(options?: DesktopOrchestratorOptions): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    registerDomainAction(pi, "orchestrator", "spawn", {
      name: ORCHESTRATOR_SPAWN_TOOL,
      label: "Spawn Worktree Worker",
      description:
        "Split one self-contained task into an isolated OS worker process with its own Git worktree. " +
        "Use it for independent, parallel implementation/verification work that can run without the parent context. " +
        "Each worker can edit files and run commands only inside its worktree; its report and changed files return in the status panel.",
      promptSnippet: "Run a task in an isolated worker process and Git worktree",
      promptGuidelines: [
        "Give each worker a standalone brief; it cannot see this conversation.",
        "Use parallel workers only for genuinely independent tasks (different modules or files).",
        "Spawn at most four workers at once and collect their reports before finalizing.",
        "Write .pi/tasks/<taskId>/contract.json first and run npm run task:check, then pass taskId so the gate can verify the split.",
      ],
      parameters: SpawnParams,
      defaultActive: false,
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        try {
          const gate = checkTaskContractGate({
            cwd: ctx.cwd,
            taskId: params.taskId,
            task: params.task,
            gateEnabled: options?.isContractGateEnabled ? options.isContractGateEnabled() : undefined,
          });
          if (!gate.ok) {
            throw new OrchestratorError("E_INVALID_PARAMS", "任务契约未通过检查 " + (gate.code || "") + " " + (gate.message || ""));
          }
          const task = await spawnOrchestratorTask({
            cwd: ctx.cwd,
            task: params.task,
            ...(params.name ? { name: params.name } : {}),
            ...(params.targetCwd ? { targetCwd: params.targetCwd } : {}),
            ...(params.branchName ? { branchName: params.branchName } : {}),
            // 让分支名按契约解析（切片归属），而不是写死 piforge/orchestrator-<id>
            ...(params.taskId ? { taskId: params.taskId } : {}),
            ...(params.allowBash ? { allowBash: true } : {}),
            parentSessionId: ctx.sessionManager.getSessionId(),
          });
          return {
            content: [{ type: "text" as const, text: summary(task) }],
            details: { kind: "orchestrator", ok: true, task },
          };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return {
            content: [{
              type: "text" as const,
              text: error instanceof OrchestratorError
                ? `Could not spawn worker: ${message}`
                : `Worker failed to start: ${message}`,
            }],
            details: { kind: "orchestrator", ok: false, error: message },
          };
        }
      },
    });

    registerDomainAction(pi, "orchestrator", "status", {
      name: ORCHESTRATOR_STATUS_TOOL,
      label: "Orchestrator Status",
      description: "List orchestration workers, their worktrees, status, changed files and reports. Use after spawning workers.",
      promptSnippet: "Check worktree worker progress and reports",
      parameters: StatusParams,
      defaultActive: false,
      async execute(_toolCallId, params) {
        const tasks = listOrchestratorTasks().filter((task) => !params.id || matchesWorkerId(task, params.id));
        if (tasks.length === 0) {
          return {
            content: [{ type: "text" as const, text: params.id ? `No worker ${params.id}` : "No orchestration workers." }],
            details: { kind: "orchestrator", ok: true, tasks: [] },
          };
        }
        return {
          content: [{ type: "text" as const, text: tasks.map(summary).join("\n\n---\n\n") }],
          details: { kind: "orchestrator", ok: true, tasks },
        };
      },
    });

    registerDomainAction(pi, "orchestrator", "merge", {
      name: ORCHESTRATOR_MERGE_TOOL,
      label: "Merge Worktree Worker",
      description:
        "Merge a finished worker's branch back into the current checkout with 'git merge --no-ff'. " +
        "Refuses while the worker is still running, when the checkout has uncommitted changes, or when the branch has nothing new; " +
        "on conflict it aborts the merge and reports the conflicting files.",
      promptSnippet: "Merge a finished worker branch back into this checkout",
      promptGuidelines: [
        "Call orchestrator_status first and only merge workers that have finished.",
        "Commit or stash your own changes before merging — a dirty checkout is rejected, not stashed.",
        "After merging, run the project's checks before telling the user the work is done.",
      ],
      parameters: MergeParams,
      defaultActive: false,
      async execute(_toolCallId, params): Promise<{
        content: Array<{ type: "text"; text: string }>;
        details: { kind: string; ok: boolean; merge?: MergeBackResult; error?: string };
      }> {
        try {
          const result = await mergeBackOrchestratorTask(params.id);
          const files = result.files.length > 0 ? result.files.slice(0, 40).join("\n  ") : "(no file list reported)";
          return {
            content: [{
              type: "text" as const,
              text: [
                `Merged ${result.branchName} into ${result.targetBranch || "current branch"} as ${result.commit}.`,
                `Files:\n  ${files}`,
              ].join("\n"),
            }],
            details: { kind: "orchestrator", ok: true, merge: result },
          };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return {
            content: [{ type: "text" as const, text: `Could not merge: ${message}` }],
            details: { kind: "orchestrator", ok: false, error: message },
          };
        }
      },
    });
  };
}

export function desktopOrchestratorInlineExtension(options?: DesktopOrchestratorOptions): InlineExtension {
  return {
    name: "desktop-orchestrator",
    factory: createDesktopOrchestratorFactory(options),
  };
}
