/**
 * 派活：选机器（硬规则）+ 任务台账（落盘状态机）。
 *
 * 决策权在宿主侧，不交给 LLM：peer 表、心跳、负载、能力标签一律不进 prompt，
 * 模型只看到一个 dispatch_remote 工具。省 token 的全部收益都来自这一条。
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  FABRIC_DEADLINE_MS,
  type FabricDeadlineClass,
  type FabricGrant,
} from "../../contract/domains/fabric.ts";
import { type ArtifactRef, isArtifactRef } from "./artifacts.ts";

/** 预计时长低于这个值就留在本地：跨机往返 + 排队比本地跑还贵。 */
export const REMOTE_MIN_ESTIMATE_MS = 60_000;
/** 心跳超过这个年龄就当离线（HEARTBEAT_TIMEOUT_MS 60s 太慢，局域网不需要等那么久）。 */
export const PEER_ONLINE_HB_MS = 5_000;
/** 队列深度上限：有活在跑就不接新活，避免「派过去排队」变成隐性超时。 */
export const PEER_MAX_QUEUE = 0;

const GRANT_RANK: Record<FabricGrant, number> = {
  "read-only": 0,
  "workspace-rw": 1,
  "workspace-rw+bash": 2,
};

export interface PeerCandidate {
  nodeId: string;
  name: string;
  online: boolean;
  hbAgeMs: number | null;
  queueDepth: number;
  labels: readonly string[];
  grants: FabricGrant;
}

export interface DispatchNeed {
  labels: readonly string[];
  estimatedMs: number;
  /** 任务要求的最低档位；缺省 read-only。 */
  grant?: FabricGrant;
}

export type DispatchRejection =
  | "E_LOCAL_FASTER"
  | "E_NO_PEERS"
  | "E_PEER_OFFLINE"
  | "E_PEER_BUSY"
  | "E_NO_LABEL"
  | "E_GRANT_TOO_LOW";

export type DispatchDecision =
  | { ok: true; peerId: string; reason: string; considered: number }
  | { ok: false; code: DispatchRejection; reason: string; considered: number };

/**
 * 四条规则全满足才派：
 *   1. 在线且心跳新鲜；2. 队列空；3. 能力标签齐全；4. 预计时长够长。
 * 多个候选时按「队列浅 → 心跳新 → 名字」排序，保证同一输入永远派到同一台（可复现）。
 */
export function choosePeer(
  candidates: readonly PeerCandidate[],
  need: DispatchNeed,
): DispatchDecision {
  const considered = candidates.length;
  if (considered === 0) {
    return { ok: false, code: "E_NO_PEERS", reason: "还没有已配对机器", considered };
  }
  if (!(need.estimatedMs >= REMOTE_MIN_ESTIMATE_MS)) {
    return {
      ok: false,
      code: "E_LOCAL_FASTER",
      reason: `预计 ${need.estimatedMs}ms < ${REMOTE_MIN_ESTIMATE_MS}ms，本地跑更快`,
      considered,
    };
  }
  const required = need.grant ?? "read-only";
  const online = candidates.filter(
    (peer) => peer.online && peer.hbAgeMs !== null && peer.hbAgeMs <= PEER_ONLINE_HB_MS,
  );
  if (online.length === 0) {
    return { ok: false, code: "E_PEER_OFFLINE", reason: "已配对机器都不在线", considered };
  }
  const labelled = online.filter((peer) =>
    need.labels.every((label) => peer.labels.includes(label)),
  );
  if (labelled.length === 0) {
    return {
      ok: false,
      code: "E_NO_LABEL",
      reason: `没有机器具备能力标签 ${need.labels.join(",") || "(空)"}`,
      considered,
    };
  }
  const allowed = labelled.filter((peer) => GRANT_RANK[peer.grants] >= GRANT_RANK[required]);
  if (allowed.length === 0) {
    return {
      ok: false,
      code: "E_GRANT_TOO_LOW",
      reason: `拥有该能力的机器权限档位低于 ${required}`,
      considered,
    };
  }
  const idle = allowed.filter((peer) => peer.queueDepth <= PEER_MAX_QUEUE);
  if (idle.length === 0) {
    return { ok: false, code: "E_PEER_BUSY", reason: "拥有该能力的机器都在忙", considered };
  }
  const [best] = idle.slice().sort((a, b) => {
    if (a.queueDepth !== b.queueDepth) return a.queueDepth - b.queueDepth;
    if ((a.hbAgeMs ?? Infinity) !== (b.hbAgeMs ?? Infinity)) {
      return (a.hbAgeMs ?? Infinity) - (b.hbAgeMs ?? Infinity);
    }
    return a.name.localeCompare(b.name);
  });
  return {
    ok: true,
    peerId: best.nodeId,
    reason: `selected ${best.name} (queue=${best.queueDepth}, hb=${best.hbAgeMs}ms)`,
    considered,
  };
}

export type TaskState =
  | "submitted"
  | "accepted"
  | "running"
  | "done"
  | "failed"
  | "lost"
  | "cancelled";

export type TaskDirection = "outbound" | "inbound";

export interface TaskRecord {
  taskId: string;
  direction: TaskDirection;
  peerId: string;
  state: TaskState;
  deadlineClass: FabricDeadlineClass;
  deadlineAt: number;
  createdAt: number;
  updatedAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  inputRef: ArtifactRef | null;
  resultRef: ArtifactRef | null;
  diffRef: ArtifactRef | null;
  workspaceHint: string;
  summary: string;
  /** 最近一次进度说明（running 期间有用；终态后保留最后一次）。 */
  progress: string;
  /** 结构化的进度代码与参数：接收方按自己的语言渲染，不用产生方的文案。 */
  progressCode: string;
  progressParams: Record<string, string | number> | null;
  progressAt: number | null;
  files: string[];
  exitCode: number | null;
  error: string | null;
  /** 干活方 journal：重启后能回答「我上次有没有接这个活」，否则 A 只能盲目重派。 */
  pid: number | null;
}

export class TaskLedgerError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "TaskLedgerError";
    this.code = code;
  }
}

const TERMINAL: ReadonlySet<TaskState> = new Set(["done", "failed", "lost", "cancelled"]);

export function isTerminalState(state: TaskState): boolean {
  return TERMINAL.has(state);
}

/** 内容寻址的任务 id：同一份任务（同样的 need + 输入）重复派发只有一个 id。 */
export function taskIdFor(input: {
  peerId?: string;
  prompt: string;
  inputSha256?: string | null;
  deadlineClass: FabricDeadlineClass;
}): string {
  return createHash("sha256")
    .update(input.prompt)
    .update("\u0000")
    .update(input.inputSha256 ?? "")
    .update("\u0000")
    .update(input.deadlineClass)
    .digest("hex")
    .slice(0, 16);
}

export function taskLedgerDir(agentDir: string, direction: TaskDirection): string {
  return join(agentDir, "fabric", "tasks", direction);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function validate(record: unknown): TaskRecord {
  if (!isRecord(record)) throw new TaskLedgerError("E_INVALID_PARAMS", "task must be an object");
  const taskId = typeof record.taskId === "string" ? record.taskId : "";
  if (!/^[0-9a-f]{16}$/.test(taskId)) {
    throw new TaskLedgerError("E_INVALID_PARAMS", "taskId must be 16 hex characters");
  }
  const state = record.state;
  if (
    typeof state !== "string" ||
    ![
      "submitted",
      "accepted",
      "running",
      "done",
      "failed",
      "lost",
      "cancelled",
    ].includes(state)
  ) {
    throw new TaskLedgerError("E_INVALID_PARAMS", "unknown task state");
  }
  const deadlineClass = record.deadlineClass;
  if (
    typeof deadlineClass !== "string" ||
    !["quick", "build", "long"].includes(deadlineClass)
  ) {
    throw new TaskLedgerError("E_INVALID_PARAMS", "unknown deadline class");
  }
  return {
    taskId,
    direction: record.direction === "inbound" ? "inbound" : "outbound",
    peerId: typeof record.peerId === "string" ? record.peerId : "",
    state: state as TaskState,
    deadlineClass: deadlineClass as FabricDeadlineClass,
    deadlineAt: typeof record.deadlineAt === "number" ? record.deadlineAt : 0,
    createdAt: typeof record.createdAt === "number" ? record.createdAt : 0,
    updatedAt: typeof record.updatedAt === "number" ? record.updatedAt : 0,
    startedAt: typeof record.startedAt === "number" ? record.startedAt : null,
    finishedAt: typeof record.finishedAt === "number" ? record.finishedAt : null,
    inputRef: isArtifactRef(record.inputRef) ? (record.inputRef as ArtifactRef) : null,
    resultRef: isArtifactRef(record.resultRef) ? (record.resultRef as ArtifactRef) : null,
    diffRef: isArtifactRef(record.diffRef) ? (record.diffRef as ArtifactRef) : null,
    workspaceHint: typeof record.workspaceHint === "string" ? record.workspaceHint : "",
    summary: typeof record.summary === "string" ? record.summary.slice(0, 2_000) : "",
    progress: typeof record.progress === "string" ? record.progress.slice(0, 200) : "",
    progressCode: typeof record.progressCode === "string" ? record.progressCode.slice(0, 40) : "",
    progressParams:
      record.progressParams && typeof record.progressParams === "object"
        ? (record.progressParams as Record<string, string | number>)
        : null,
    progressAt: typeof record.progressAt === "number" ? record.progressAt : null,
    files: Array.isArray(record.files)
      ? record.files.filter((item): item is string => typeof item === "string").slice(0, 200)
      : [],
    exitCode: typeof record.exitCode === "number" ? record.exitCode : null,
    error: typeof record.error === "string" ? record.error : null,
    pid: typeof record.pid === "number" ? record.pid : null,
  };
}

export class TaskLedger {
  readonly direction: TaskDirection;
  private readonly dir: string;

  constructor(agentDir: string, direction: TaskDirection, overrideDir?: string) {
    this.direction = direction;
    this.dir = overrideDir ?? taskLedgerDir(agentDir, direction);
  }

  private fileFor(taskId: string): string {
    return join(this.dir, `${taskId}.json`);
  }

  create(input: {
    taskId: string;
    peerId: string;
    deadlineClass: FabricDeadlineClass;
    workspaceHint?: string;
    inputRef?: ArtifactRef | null;
    now?: number;
  }): TaskRecord {
    const now = input.now ?? Date.now();
    const existing = this.get(input.taskId);
    if (existing) return existing;
    const record: TaskRecord = {
      taskId: input.taskId,
      direction: this.direction,
      peerId: input.peerId,
      state: "submitted",
      deadlineClass: input.deadlineClass,
      deadlineAt: now + FABRIC_DEADLINE_MS[input.deadlineClass],
      createdAt: now,
      updatedAt: now,
      startedAt: null,
      finishedAt: null,
      inputRef: input.inputRef ?? null,
      resultRef: null,
      diffRef: null,
      workspaceHint: input.workspaceHint ?? "",
      summary: "",
      progress: "",
      progressCode: "",
      progressParams: null,
      progressAt: null,
      files: [],
      exitCode: null,
      error: null,
      pid: null,
    };
    this.write(record);
    return record;
  }

  get(taskId: string): TaskRecord | null {
    const file = this.fileFor(taskId);
    if (!existsSync(file)) return null;
    try {
      return validate(JSON.parse(readFileSync(file, "utf8")) as unknown);
    } catch {
      return null;
    }
  }

  list(): TaskRecord[] {
    if (!existsSync(this.dir)) return [];
    const records: TaskRecord[] = [];
    for (const name of readdirSync(this.dir)) {
      if (!/^[0-9a-f]{16}\.json$/.test(name)) continue;
      const record = this.get(name.slice(0, 16));
      if (record) records.push(record);
    }
    return records.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  update(taskId: string, patch: Partial<TaskRecord> & { state?: TaskState }, now = Date.now()): TaskRecord {
    const current = this.get(taskId);
    if (!current) throw new TaskLedgerError("E_TASK_UNKNOWN", `unknown task ${taskId}`);
    const state = patch.state ?? current.state;
    if (isTerminalState(current.state) && current.state !== state) {
      throw new TaskLedgerError("E_TASK_TERMINAL", `task ${taskId} already ${current.state}`);
    }
    const next: TaskRecord = {
      ...current,
      ...patch,
      taskId: current.taskId,
      direction: current.direction,
      state,
      updatedAt: now,
      startedAt:
        patch.startedAt ?? (state === "running" && current.startedAt === null ? now : current.startedAt),
      finishedAt: isTerminalState(state) ? (patch.finishedAt ?? now) : current.finishedAt,
    };
    this.write(next);
    return next;
  }

  /** 断线对账：超过 deadline 还没进终态就是 lost。只判「超时」，不判「网络抖动」。 */
  reconcile(now = Date.now()): { lost: string[] } {
    const lost: string[] = [];
    for (const record of this.list()) {
      if (isTerminalState(record.state)) continue;
      if (now <= record.deadlineAt) continue;
      this.update(
        record.taskId,
        { state: "lost", error: `deadline exceeded (${record.deadlineClass})` },
        now,
      );
      lost.push(record.taskId);
    }
    return { lost };
  }

  /** 所有被任务引用的对象 sha256：artifact 的 TTL 清理靠它区分「有主」和「无主」。 */
  references(): string[] {
    const refs = new Set<string>();
    for (const record of this.list()) {
      for (const ref of [record.inputRef, record.resultRef, record.diffRef]) {
        if (ref) refs.add(ref.sha256);
      }
    }
    return [...refs];
  }

  /** 只清终态任务记录，避免把正在跑的对账信息删掉。 */
  prune(olderThanMs: number, now = Date.now()): number {
    let removed = 0;
    for (const record of this.list()) {
      if (!isTerminalState(record.state)) continue;
      if (now - record.updatedAt <= olderThanMs) continue;
      rmSync(this.fileFor(record.taskId), { force: true });
      removed += 1;
    }
    return removed;
  }

  private write(record: TaskRecord): void {
    mkdirSync(dirname(this.fileFor(record.taskId)), { recursive: true });
    const file = this.fileFor(record.taskId);
    const temp = `${file}.tmp`;
    writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`, "utf8");
    renameSync(temp, file);
  }
}
