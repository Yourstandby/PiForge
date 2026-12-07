/**
 * Process-isolated Session Orchestrator (v0.7.0 module 3).
 *
 * Each task gets:
 *   - a real Git worktree created by the existing ownership-marked helper,
 *   - a separate OS worker process (`orchestrator-worker.js`) running one
 *     AgentSession in that worktree,
 *   - a JSON-lines result channel back to the Host.
 *
 * The Host never shares its AgentSession with a worker. The worker can edit
 * only its own worktree; the parent session keeps the repository root.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir } from "./sdk-adapter.ts";
import { pruneAgentSessions } from "./agent-sessions.ts";
import { appendSkillOutcome } from "./skill-stats-store.ts";
import type {
  OrchestratorSpawnInput,
  OrchestratorTaskView,
} from "../contract/domains/orchestrator.ts";
import type { SubagentToolCallView } from "../contract/domains/subagents.ts";
import type { ManagedProcessStatus } from "../contract/domains/processes.ts";
import { withGitWorktree, type GitWorktreeResult } from "../lib/git-worktree.ts";
import { resolveBranchName } from "./branch-name.ts";
import { addAllowedRoot, authorizePath } from "./allowed-roots.ts";
import { existsSync, symlinkSync } from "node:fs";
import { assertTransition, isTerminalStatus, statusAfterExit } from "./process-state.ts";
import { terminateProcessTree } from "./process-killer.ts";
import type {
  OrchestratorWorkerConfig,
  OrchestratorWorkerMessage,
} from "./orchestrator-protocol.ts";
import { mergeOrchestratorBranch, MergeBackError, type MergeBackResult } from "./orchestrator-merge.ts";
import { getCollabBoard } from "./collab-board.ts";
import { runBoardAction, type BoardActionInput } from "./board-actions.ts";
import type { GitRunner } from "../lib/git-worktree.ts";

const MAX_WORKERS = 4;
const MAX_RETAINED = 20;
const MAX_OUTPUT_CHARS = 40_000;
const WORKER_TIMEOUT_MS = 30 * 60_000;

export interface WorkerHandle {
  pid: number | null;
  /** Request termination of the whole worker tree. */
  kill: () => void;
  /**
   * Host → worker 的单向通道：黑板的应答从这里回传。
   * 缺省表示该实现只能收不能发，黑板请求会立刻以错误收场（不会让 worker 空等）。
   */
  send?: (message: OrchestratorWorkerMessage) => void;
}

export interface WorkerLaunchHandlers {
  onMessage: (message: OrchestratorWorkerMessage) => void;
  onExit: (code: number | null, signal: string | null) => void;
  onError: (error: Error) => void;
}

export type LaunchOrchestratorWorker = (
  config: OrchestratorWorkerConfig,
  handlers: WorkerLaunchHandlers,
) => WorkerHandle;

export interface OrchestratorDependencies {
  authorizeTarget?: (target: string) => Promise<string>;
  createWorktree?: <T>(
    options: { sourceCwd: string; targetCwd: string; branchName?: string },
    operation: (worktree: GitWorktreeResult) => T | Promise<T>,
  ) => Promise<T>;
  launchWorker?: LaunchOrchestratorWorker;
  /** Test-only root for config files / scratch worktrees. */
  worktreeRoot?: string;
}

interface TaskRecord {
  view: OrchestratorTaskView;
  handle: WorkerHandle | null;
  timer: ReturnType<typeof setTimeout> | null;
}

const records = new Map<string, TaskRecord>();
const listeners = new Set<(task: OrchestratorTaskView) => void>();

export class OrchestratorError extends Error {
  readonly code:
    | "E_INVALID_PARAMS"
    | "E_LIMIT"
    | "E_WORKTREE"
    | "E_WORKER"
    | "E_NOT_FINISHED"
    | "E_NOT_GIT"
    | "E_DETACHED"
    | "E_DIRTY_TREE"
    | "E_NOTHING_TO_MERGE"
    | "E_CONFLICT"
    | "E_MERGE_FAILED";

  constructor(code: OrchestratorError["code"], message: string) {
    super(message);
    this.name = "OrchestratorError";
    this.code = code;
  }
}

export function onOrchestratorChange(listener: (task: OrchestratorTaskView) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function notify(record: TaskRecord): void {
  const snapshot = snapshotView(record);
  for (const listener of [...listeners]) {
    try {
      listener(snapshot);
    } catch (error) {
      console.error("orchestrator listener failed:", error);
    }
  }
}

function snapshotView(record: TaskRecord): OrchestratorTaskView {
  const view = record.view;
  return {
    ...view,
    durationMs: Math.max(0, (view.finishedAt ?? Date.now()) - view.startedAt),
    toolCalls: view.toolCalls.map((call) => ({ ...call })),
    filesChanged: [...view.filesChanged],
    verification: { ...view.verification, evidence: [...view.verification.evidence] },
  };
}

/**
 * 把主仓库的 node_modules 链进 worktree（零拷贝）。
 *
 * 不这么做，worktree 里跑 pre-commit 钩子必然失败（缺 minimatch 之类），worker 只能
 * --no-verify 提交 —— 提交闸门被环境废掉，而 worker 还会把「我绕过了」写成一条漂亮的
 * 偏差说明。npm ci 要几分钟且每个 worktree 一份，链接是唯一现实的选择。
 *
 * 已知副作用：worker 在 worktree 里跑 npm install 会写进主仓库的 node_modules。
 * 这是有意的取舍 —— 比静默丢掉提交闸门好。
 */
export function linkDependenciesIntoWorktree(worktreeCwd: string, repoRoot: string): void {
  const source = join(repoRoot, "node_modules");
  const target = join(worktreeCwd, "node_modules");
  if (!existsSync(source) || existsSync(target)) return;
  try {
    symlinkSync(source, target, process.platform === "win32" ? "junction" : "dir");
  } catch {
    // 链接失败不该让 worker 起不来：报告里会显示钩子失败，人能判断。
  }
}

/** worker 的 id 是随机 uuid，人给的是 name —— 两边都认。 */
export function matchesWorkerId(view: { id: string; name: string }, idOrName: string): boolean {
  return view.id === idOrName || view.name === idOrName;
}

function findRecord(idOrName: string): TaskRecord | undefined {
  const byId = records.get(idOrName);
  if (byId) return byId;
  for (const record of records.values()) {
    if (record.view.name === idOrName) return record;
  }
  return undefined;
}

export function listOrchestratorTasks(): OrchestratorTaskView[] {
  return [...records.values()]
    .map(snapshotView)
    .sort((a, b) => a.startedAt - b.startedAt);
}

export function getOrchestratorTask(id: string): OrchestratorTaskView | null {
  const record = findRecord(id);
  return record ? snapshotView(record) : null;
}

export interface WaitForOrchestratorOptions {
  /** 多久还没终态就放弃等待。**不 kill**，只是把当前快照交回去。 */
  timeoutMs?: number;
  /** record 被 prune 之后事件再也不来，靠这个间隔兜底重新查一次。 */
  pollMs?: number;
}

/**
 * 等一个 worker 走到终态。
 *
 * 之前只有 `listOrchestratorTasks` / `getOrchestratorTask` 两个轮询接口，调用方
 * 想"派出去就等结果"得自己写定时器 + 超时 + 清理。loop driver 的 dispatch 正是
 * 这个形状，所以补一个 Promise 版本，别让每个调用方各写一遍（各写一遍就各错一遍）。
 *
 * 语义刻意定成三条：
 *   - 已经是终态 → 立刻返回快照。
 *   - 等待期间 record 被 prune（超过 MAX_RETAINED）→ 返回 null，调用方当 lost 处理。
 *     "我等的东西不见了"必须能表达，否则只能靠超时兜着。
 *   - 超时 → 返回**当前快照**，不 kill。按 Q7 的 fail-closed：认不出来就不动它，
 *     杀一个还活着的 worker，比让它多跑一轮贵得多。
 */
export function waitForOrchestratorTask(
  id: string,
  options: WaitForOrchestratorOptions = {},
): Promise<OrchestratorTaskView | null> {
  const timeoutMs = options.timeoutMs ?? WORKER_TIMEOUT_MS;
  const pollMs = Math.max(10, options.pollMs ?? 250);

  return new Promise((resolve) => {
    let settled = false;
    let unsubscribe: () => void = () => {};
    let timer: ReturnType<typeof setTimeout> | null = null;
    let poller: ReturnType<typeof setInterval> | null = null;

    const finish = (value: OrchestratorTaskView | null): void => {
      if (settled) return;
      settled = true;
      unsubscribe();
      if (timer) clearTimeout(timer);
      if (poller) clearInterval(poller);
      resolve(value);
    };

    const settleIfDone = (): void => {
      const view = getOrchestratorTask(id);
      if (!view) {
        finish(null);
        return;
      }
      if (isTerminalStatus(view.status)) finish(view);
    };

    unsubscribe = onOrchestratorChange((task) => {
      if (task.id !== id) return;
      if (isTerminalStatus(task.status)) finish(task);
    });

    timer = setTimeout(() => finish(getOrchestratorTask(id)), timeoutMs);
    poller = setInterval(settleIfDone, pollMs);

    // 已有结果时同步返回，别等一拍。
    settleIfDone();
  });
}

function setStatus(record: TaskRecord, next: ManagedProcessStatus): void {
  if (record.view.status === next) return;
  assertTransition(record.view.status, next);
  record.view.status = next;
  if (isTerminalStatus(next)) {
    record.view.finishedAt ??= Date.now();
    record.view.activity = "idle";
    if (record.timer) clearTimeout(record.timer);
    record.timer = null;
  }
}

function activeCount(): number {
  return [...records.values()].filter((record) => !isTerminalStatus(record.view.status)).length;
}

function pruneFinished(): void {
  const finished = [...records.values()]
    .filter((record) => isTerminalStatus(record.view.status))
    .sort((a, b) => (a.view.finishedAt ?? 0) - (b.view.finishedAt ?? 0));
  while (finished.length > MAX_RETAINED) {
    const oldest = finished.shift();
    if (oldest) records.delete(oldest.view.id);
  }
}

function appendOutput(record: TaskRecord, text: string): void {
  const clean = text.trim();
  if (!clean) return;
  const combined = record.view.output ? `${record.view.output}\n\n${clean}` : clean;
  record.view.output = combined.length > MAX_OUTPUT_CHARS
    ? `…${combined.slice(-MAX_OUTPUT_CHARS)}`
    : combined;
}

function updateTool(record: TaskRecord, call: SubagentToolCallView): void {
  const existing = record.view.toolCalls.find((item) => item.id === call.id);
  if (existing) Object.assign(existing, call);
  else record.view.toolCalls.push({ ...call });
}

function finish(record: TaskRecord, message: Extract<OrchestratorWorkerMessage, { type: "finished" }>): void {
  if (message.output.trim()) record.view.output = message.output;
  else appendOutput(record, message.output);
  record.view.toolCalls = message.toolCalls.map((call) => ({ ...call }));
  record.view.filesChanged = [...message.filesChanged];
  if (message.usage) record.view.usage = { ...message.usage };
  record.view.verified = message.verification.verified;
  record.view.verification = {
    ...message.verification,
    evidence: [...message.verification.evidence],
  };
  if (!message.ok) {
    record.view.error = message.error ?? "worker reported failure";
    if (!isTerminalStatus(record.view.status)) setStatus(record, "crashed");
  } else if (!isTerminalStatus(record.view.status)) {
    setStatus(record, "exited");
  }
  try {
    // 归因：这次任务读过的 skill，按「任务是否真的通过」记一次成/败。
    appendSkillOutcome({
      task: record.view.id,
      cwd: record.view.repoRoot ?? "",
      ok: Boolean(message.ok && message.verification.verified),
    });
  } catch {
    // 统计失败不该影响收尾。
  }
  pruneFinished();
  notify(record);
}

function defaultWorktreeRoot(): string {
  return join(homedir(), ".pi", "orchestrator-worktrees");
}

/**
 * worker 入口跟 Host 自己是同一个目录（靠 `import.meta.url` 定位）。
 *
 * 单独抽出来是因为它**必须能在 spawn 之前检查**：打包时漏了这个兄弟文件，
 * 过去的表现是「spawn 成功 → 子进程秒退 → 状态成 crashed/stopped，report 里
 * 只有一段 Cannot find module」，用户完全看不出是安装缺件。
 */
export function resolveOrchestratorWorkerEntry(): string {
  return fileURLToPath(new URL("./orchestrator-worker.js", import.meta.url));
}

/**
 * 预检：返回缺失说明，或 null 表示入口在。
 *
 * 源码树里跑测试时只有 `orchestrator-worker.ts`（没有 .js），这种情况放行，
 * 真正启动时用的是调用方注入的 launchWorker。
 */
export function checkOrchestratorWorkerEntry(entry = resolveOrchestratorWorkerEntry()): string | null {
  if (existsSync(entry)) return null;
  const sourceSibling = entry.replace(/\.js$/, ".ts");
  if (existsSync(sourceSibling)) return null;
  return `orchestrator worker entry is missing: ${entry} (rebuild with \`npm run build:agent-host\`; packaged installs need a reinstall)`;
}

function defaultLaunch(config: OrchestratorWorkerConfig, handlers: WorkerLaunchHandlers): WorkerHandle {
  const runDir = join(getAgentDir(), "orchestrator");
  mkdirSync(runDir, { recursive: true });
  const configPath = join(runDir, `${config.taskId}.json`);
  writeFileSync(configPath, JSON.stringify(config), { encoding: "utf8", mode: 0o600 });
  const workerEntry = resolveOrchestratorWorkerEntry();
  let child: ChildProcess;
  try {
    child = spawn(process.execPath, [workerEntry], {
      cwd: config.cwd,
      env: {
        ...process.env,
        // In the packaged app process.execPath is PiForge.exe; this makes it
        // behave as Node for the worker entry (same contract as the Host).
        ELECTRON_RUN_AS_NODE: "1",
        PIFORGE_ORCHESTRATOR_CONFIG_PATH: configPath,
        // 让 worker 侧的 skill 读统计能归到正确的任务与主仓库。
        PIFORGE_TASK_ID: config.taskId,
        PIFORGE_TASK_CWD: config.parentCwd ?? config.cwd,
      },
      // stdin 必须开着：黑板是「worker 发请求 → Host 分 seq → 回结果」的单向问答，
      // 没有回传通道 worker 就只能干等到超时。
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
    });
  } catch (error) {
    rmSync(configPath, { force: true });
    throw error;
  }

  const send = (message: OrchestratorWorkerMessage): void => {
    try {
      child.stdin?.write(`${JSON.stringify(message)}\n`);
    } catch {
      // worker 已经走了：应答直接丢弃，等待方会按超时收场。
    }
  };

  let buffer = "";
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    buffer += chunk;
    let index = buffer.indexOf("\n");
    while (index >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line) {
        try {
          handlers.onMessage(JSON.parse(line) as OrchestratorWorkerMessage);
        } catch {
          handlers.onMessage({ type: "progress", text: line.slice(0, 2_000) });
        }
      }
      index = buffer.indexOf("\n");
    }
  });
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    const text = chunk.trim();
    if (text) handlers.onMessage({ type: "progress", text: `[stderr] ${text.slice(0, 2_000)}` });
  });
  child.once("error", (error) => handlers.onError(error));
  child.once("exit", (code, signal) => {
    rmSync(configPath, { force: true });
    void terminateProcessTree({ pid: child.pid ?? 0, force: true }).catch(() => undefined);
    handlers.onExit(code, signal);
  });
  return {
    pid: child.pid ?? null,
    kill: () => {
      if (child.pid) {
        void terminateProcessTree({ pid: child.pid, force: false }).catch(() => child.kill());
      }
    },
    send,
  };
}

export async function spawnOrchestratorTask(
  input: OrchestratorSpawnInput,
  deps: OrchestratorDependencies = {},
): Promise<OrchestratorTaskView> {
  if (!input.cwd?.trim()) throw new OrchestratorError("E_INVALID_PARAMS", "cwd is required");
  if (!input.task?.trim()) throw new OrchestratorError("E_INVALID_PARAMS", "task is required");
  if (!input.parentSessionId?.trim()) throw new OrchestratorError("E_INVALID_PARAMS", "parentSessionId is required");
  if (activeCount() >= MAX_WORKERS) {
    throw new OrchestratorError("E_LIMIT", `At most ${MAX_WORKERS} workers can run at once`);
  }
  // 先看 worker 入口在不在，再动 Git：缺件时不该留下一个没人跑的工作树。
  if (!deps.launchWorker) {
    const missing = checkOrchestratorWorkerEntry();
    if (missing) throw new OrchestratorError("E_WORKER", missing);
  }

  const id = randomUUID();
  const root = deps.worktreeRoot ?? defaultWorktreeRoot();
  // 顺手回收上一轮遗留：工作树已删、会话目录还在的那种。失败不影响 spawn。
  try {
    pruneAgentSessions(root);
  } catch {
    // 清理是尽力而为。
  }
  const target = input.targetCwd?.trim()
    ? input.targetCwd.trim()
    : join(root, `${basename(input.cwd)}-${id.slice(0, 8)}`);
  const authorize = deps.authorizeTarget ?? (async (path) => {
    // The default scratch root is Host-owned; register it so the normal file
    // policy applies to the new worktree without widening to the repository
    // parent. A caller-provided target still has to pass the normal policy.
    if (!input.targetCwd?.trim()) {
      mkdirSync(root, { recursive: true });
      addAllowedRoot(root);
    }
    return authorizePath(path, "write");
  });
  const createWorktree = deps.createWorktree ?? withGitWorktree;
  const launch = deps.launchWorker ?? defaultLaunch;

  // 一个工作树 = 一个分支。名字从契约解析，让运行时和离线合流脚本认同一套命名。
  const branch = resolveBranchName({
    cwd: input.cwd,
    explicit: input.branchName ?? null,
    taskId: input.taskId ?? null,
    task: input.task,
  });

  const record: TaskRecord = {
    view: {
      id,
      name: input.name?.trim() || `worker-${id.slice(0, 6)}`,
      task: input.task.trim(),
      parentSessionId: input.parentSessionId,
      parentTaskId: input.parentTaskId?.trim() || null,
      status: "starting",
      activity: "working",
      cwd: target,
      branchName: branch.branchName || `piforge/orchestrator-${id.slice(0, 8)}`,
      repoRoot: null,
      workerPid: null,
      startedAt: Date.now(),
      finishedAt: null,
      durationMs: 0,
      verified: false,
      output: "",
      toolCalls: [],
      filesChanged: [],
      verification: { verified: false, reason: "waiting for worker", evidence: [], checkedAt: Date.now() },
      allowBash: input.allowBash === true,
      mergedAt: null,
      mergedCommit: null,
    },
    handle: null,
    timer: null,
  };
  records.set(id, record);

  try {
    const authorized = await authorize(target);
    record.view.cwd = authorized;
    await createWorktree(
      {
        sourceCwd: input.cwd,
        targetCwd: authorized,
        ...(record.view.branchName ? { branchName: record.view.branchName } : {}),
      },
      (worktree) => {
        addAllowedRoot(worktree.cwd);
        linkDependenciesIntoWorktree(worktree.cwd, worktree.repoRoot);
        record.view.cwd = worktree.cwd;
        record.view.branchName = worktree.branchName;
        record.view.repoRoot = worktree.repoRoot;
        return worktree;
      },
    );

    const config: OrchestratorWorkerConfig = {
      version: 1,
      taskId: id,
      parentCwd: input.cwd,
      name: record.view.name,
      task: record.view.task,
      cwd: record.view.cwd,
      parentSessionId: record.view.parentSessionId,
      parentTaskId: record.view.parentTaskId,
      allowBash: record.view.allowBash,
      ...(input.contextBudgetTokens && input.contextBudgetTokens > 0
        ? { contextBudgetTokens: input.contextBudgetTokens }
        : {}),
      board: {
        sessionId: record.view.parentSessionId,
        author: { id, name: record.view.name, role: "worker" },
      },
    };

    record.handle = launch(config, {
      onMessage: (message) => {
        if (message.type === "ready") {
          record.view.workerPid = message.pid;
          if (record.view.status === "starting") setStatus(record, "running");
          notify(record);
          return;
        }
        if (message.type === "progress") {
          appendOutput(record, message.text);
          notify(record);
          return;
        }
        if (message.type === "tool") {
          updateTool(record, message.call);
          notify(record);
          return;
        }
        if (message.type === "board") {
          /**
           * 黑板请求：**Host 是唯一的 seq 权威**。worker 自己写同一个 JSONL 也能追加成功，
           * 但两个进程各自数 seq 必然撞号，撞号之后 "since=N" 就没有确定含义了。
           * 所以 worker 只发请求，Host 执行并回结果。
           */
          const reply = (frame: OrchestratorWorkerMessage) => {
            try {
              record.handle?.send?.(frame);
            } catch {
              // 迟到的应答：worker 已经退出，丢掉。
            }
          };
          const boardConfig = config.board;
          if (!boardConfig) {
            reply({
              type: "board-result",
              requestId: message.requestId,
              ok: false,
              error: "board is not wired for this worker",
            });
            return;
          }
          void runBoardAction(
            getCollabBoard(getAgentDir(), boardConfig.sessionId),
            { board: boardConfig.sessionId, role: "worker", name: boardConfig.author.name },
            boardConfig.author.id,
            { action: message.op, ...(message.input as Omit<BoardActionInput, "action">) },
          )
            .then((result) => {
              reply({
                type: "board-result",
                requestId: message.requestId,
                ok: true,
                text: result.text,
                head: result.details.head,
                entries: result.details.entries,
              });
            })
            .catch((error: unknown) => {
              reply({
                type: "board-result",
                requestId: message.requestId,
                ok: false,
                error: error instanceof Error ? error.message : String(error),
              });
            });
          return;
        }
        if (message.type === "finished") {
          finish(record, message);
          return;
        }
        if (message.type === "error") {
          record.view.error = message.message;
          if (!isTerminalStatus(record.view.status)) setStatus(record, "crashed");
          notify(record);
        }
      },
      onExit: (code, signal) => {
        if (isTerminalStatus(record.view.status)) {
          if (record.timer) clearTimeout(record.timer);
          record.timer = null;
          return;
        }
        if (record.view.status === "stopping") {
          setStatus(record, "stopped");
        } else {
          const outcome = statusAfterExit(record.view.status, code, signal);
          setStatus(record, outcome.status);
          if (outcome.status === "crashed") {
            record.view.error ??= `worker exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "none"})`;
          }
        }
        pruneFinished();
        notify(record);
      },
      onError: (error) => {
        record.view.error = error.message;
        if (!isTerminalStatus(record.view.status)) setStatus(record, "crashed");
        notify(record);
      },
    });
    record.view.workerPid = record.handle.pid;
    record.timer = setTimeout(() => {
      record.view.error = "orchestrator worker timed out";
      record.handle?.kill();
      void stopOrchestratorTask(id);
    }, WORKER_TIMEOUT_MS);
    record.timer.unref?.();
    notify(record);
    return snapshotView(record);
  } catch (error) {
    record.view.error = error instanceof Error ? error.message : String(error);
    if (!isTerminalStatus(record.view.status)) {
      try {
        setStatus(record, "crashed");
      } catch {
        // Status may already be terminal.
      }
    }
    notify(record);
    throw new OrchestratorError("E_WORKTREE", `${record.view.error}`);
  }
}

/**
 * Merge a finished worker's branch back into the parent checkout.
 *
 * 只允许「已结束」的 worker：跑着的时候合进去，等于把半成品揉进主干。
 * 脏工作区 / 冲突 / 空分支都在 mergeOrchestratorBranch 里拒绝，这里只负责
 * 状态校验与广播，让编排面板立刻看到合并结果。
 */
export async function mergeBackOrchestratorTask(
  id: string,
  deps: { git?: GitRunner } = {},
): Promise<MergeBackResult> {
  const record = findRecord(id);
  if (!record) throw new OrchestratorError("E_INVALID_PARAMS", `unknown worker: ${id}`);
  if (!isTerminalStatus(record.view.status)) {
    throw new OrchestratorError(
      "E_NOT_FINISHED",
      `worker ${record.view.name} is still ${record.view.status}; wait for it to finish or stop it first`,
    );
  }
  if (!record.view.repoRoot || !record.view.branchName) {
    throw new OrchestratorError("E_INVALID_PARAMS", `worker ${record.view.name} has no branch to merge`);
  }
  if (record.view.mergedAt !== null) {
    return {
      repoRoot: record.view.repoRoot,
      branchName: record.view.branchName,
      targetBranch: "",
      commit: record.view.mergedCommit ?? "",
      files: [...record.view.filesChanged],
    };
  }
  try {
    const result = await mergeOrchestratorBranch(
      { repoRoot: record.view.repoRoot, branchName: record.view.branchName },
      deps.git ? { git: deps.git } : {},
    );
    record.view.mergedAt = Date.now();
    record.view.mergedCommit = result.commit;
    notify(record);
    return result;
  } catch (error) {
    if (error instanceof MergeBackError) {
      throw new OrchestratorError(error.code, error.message);
    }
    throw error;
  }
}

export async function stopOrchestratorTask(id: string): Promise<boolean> {
  const record = findRecord(id);
  if (!record) return false;
  if (isTerminalStatus(record.view.status)) return false;
  if (record.view.status === "starting" || record.view.status === "running") {
    setStatus(record, "stopping");
  }
  record.handle?.kill();
  if (!record.handle) setStatus(record, "stopped");
  notify(record);
  return true;
}

export async function stopAllOrchestratorTasks(): Promise<number> {
  const active = [...records.values()].filter((record) => !isTerminalStatus(record.view.status));
  await Promise.all(active.map((record) => stopOrchestratorTask(record.view.id)));
  return active.length;
}

/** Test helper: clear retained records without touching processes. */
export function resetOrchestratorForTest(): void {
  for (const record of records.values()) {
    if (record.timer) clearTimeout(record.timer);
  }
  records.clear();
}
