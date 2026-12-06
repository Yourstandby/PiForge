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
/**
 * 一台机器同时接几个远端任务。
 * 0 太紧：它手上有一个 5 分钟的活，你就完全派不进去，而「钉住某台」后排队等它才是本意。
 * 2 是上限：再多就会把它自己的交互会话拖垮。
 */
export const PEER_MAX_QUEUE = 2;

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
  /** 对端自报的 CPU 负载 0–1；没上报就是 null（按中性值打分，不假装空闲）。 */
  cpuLoad?: number | null;
  /** 同类任务在这台机器上的历史中位耗时；null 表示还没跑过。 */
  historyP50Ms?: number | null;
}

export interface DispatchNeed {
  labels: readonly string[];
  estimatedMs: number;
  /** 任务要求的最低档位；缺省 read-only。 */
  grant?: FabricGrant;
  /** 人钉住的机器：跳过打分直接给它，它忙也排队。 */
  pin?: string | null;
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
 * 硬门槛全满足才派：
 *   1. 在线且心跳新鲜；2. 能力标签齐全；3. 权限档位够；4. 队列没超过 PEER_MAX_QUEUE；
 *   5. 预计时长够长（短活本地更快）。
 * 过了门槛再打分（队列 / CPU / 心跳 / 历史耗时），命中钉住的那台则直接给它。
 * 同分按名字排序，保证同一输入永远派到同一台。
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
  // 人钉住的机器优先：机器只看得到队列和负载，看不到「这活只有那台有数据」。
  const pinned = need.pin ? allowed.find((peer) => peer.nodeId === need.pin) : undefined;
  if (pinned) {
    return {
      ok: true,
      peerId: pinned.nodeId,
      reason: `按你钉住的选择派给 ${pinned.name}（队列 ${pinned.queueDepth}）`,
      considered,
    };
  }
  const idle = allowed.filter((peer) => peer.queueDepth <= PEER_MAX_QUEUE);
  if (idle.length === 0) {
    return { ok: false, code: "E_PEER_BUSY", reason: "拥有该能力的机器都在忙", considered };
  }
  const ranked = idle
    .map((peer) => ({ peer, score: scorePeer(peer) }))
    .sort((a, b) => (a.score !== b.score ? a.score - b.score : a.peer.name.localeCompare(b.peer.name)));
  const best = ranked[0];
  if (!best) {
    return { ok: false, code: "E_PEER_BUSY", reason: "拥有该能力的机器都在忙", considered };
  }
  return {
    ok: true,
    peerId: best.peer.nodeId,
    reason: describeChoice(best.peer, best.score),
    considered,
  };
}

/**
 * 打分（越小越好）：队列最贵，其次 CPU，再是心跳新鲜度，最后才是历史耗时。
 * 权重写成整数常量，保证「同一份心跳快照永远算出同一个结果」——可复现优先于最优。
 */
export function scorePeer(peer: PeerCandidate): number {
  const cpu =
    typeof peer.cpuLoad === "number" && peer.cpuLoad >= 0 && peer.cpuLoad <= 1 ? peer.cpuLoad : 0.5;
  const hb = Math.min(peer.hbAgeMs ?? PEER_ONLINE_HB_MS, PEER_ONLINE_HB_MS);
  // 历史耗时折算成分钟：没跑过按 10 分钟算，避免「没历史」被当成最快。
  const history =
    typeof peer.historyP50Ms === "number" && peer.historyP50Ms > 0
      ? Math.min(peer.historyP50Ms, 3_600_000) / 60_000
      : 10;
  return peer.queueDepth * 100 + cpu * 50 + (hb / PEER_ONLINE_HB_MS) * 10 + history;
}

/** 派给谁、凭什么——这句会原样显示在任务卡片上，必须是人话。 */
export function describeChoice(peer: PeerCandidate, score: number): string {
  const parts = [
    `队列 ${peer.queueDepth}`,
    `负载 ${Math.round((peer.cpuLoad ?? 0.5) * 100)}%`,
  ];
  if (typeof peer.historyP50Ms === "number" && peer.historyP50Ms > 0) {
    parts.push(`同类活历史中位 ${Math.round(peer.historyP50Ms / 60_000)} 分钟`);
  }
  return `派给 ${peer.name}：${parts.join("，")}（分 ${Math.round(score)}）`;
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
  /** 派活时的原始文本：重派要拿同一句话再派一次，人也得看得出这活是什么。 */
  prompt: string;
  /** 干活方（B 侧）真正使用的隔离目录；发起方（A 侧）恒为空。 */
  workspaceCwd: string;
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
  /**
   * 续跑会话 id：同一串 followup 共用一个 id，B 侧据此找到工作区与历史。
   * 空字符串 = 一次性任务（跑完即回收，不占对端磁盘）。
   */
  sessionId: string;
  /** 这条任务是哪条任务的续跑；null = 原始派活。 */
  parentTaskId: string | null;
  /** 第几次续跑（原始派活 = 0）。 */
  attempt: number;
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
  /** 续跑盐：同一句话在同一会话里第 N 次发，也必须得到不同的 taskId。 */
  salt?: string;
}): string {
  return createHash("sha256")
    .update(input.prompt)
    .update("\u0000")
    .update(input.inputSha256 ?? "")
    .update("\u0000")
    .update(input.deadlineClass)
    .update("\u0000")
    .update(input.salt ?? "")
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
    prompt: typeof record.prompt === "string" ? record.prompt.slice(0, 8_000) : "",
    workspaceCwd: typeof record.workspaceCwd === "string" ? record.workspaceCwd : "",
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
    sessionId: typeof record.sessionId === "string" ? record.sessionId.slice(0, 32) : "",
    parentTaskId:
      typeof record.parentTaskId === "string" && /^[0-9a-f]{16}$/.test(record.parentTaskId)
        ? record.parentTaskId
        : null,
    attempt:
      typeof record.attempt === "number" && Number.isInteger(record.attempt) && record.attempt >= 0
        ? record.attempt
        : 0,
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
    prompt?: string;
    workspaceCwd?: string;
    inputRef?: ArtifactRef | null;
    sessionId?: string;
    parentTaskId?: string | null;
    attempt?: number;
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
      prompt: (input.prompt ?? "").slice(0, 8_000),
      workspaceCwd: input.workspaceCwd ?? "",
      summary: "",
      progress: "",
      progressCode: "",
      progressParams: null,
      progressAt: null,
      files: [],
      exitCode: null,
      error: null,
      pid: null,
      sessionId: input.sessionId ?? "",
      parentTaskId: input.parentTaskId ?? null,
      attempt: input.attempt ?? 0,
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
