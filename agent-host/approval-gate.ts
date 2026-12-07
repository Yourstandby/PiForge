/**
 * 人审门（HITL）—— 把"等人点头"做成**可恢复的持久状态**，不是一次对话。
 *
 * 为什么要落盘而不是挂在内存里：人可能十分钟后才回来，进程可能重启，别的会话可能
 * 接手。人审状态存在内存里，等于"等人"这件事只能发生在同一次 run 内 —— 那就不是门，
 * 是暂停键。
 *
 * 为什么单独一个文件而不是塞进 project.json：计划是意图（节点/依赖），审批是过程
 * （谁在等谁、批了没有）。混在一起，一次落盘失败会同时丢掉两样东西。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface ApprovalRequest {
  taskId: string;
  /** 人要知道自己在批什么。 */
  reason: string;
  /** 要看的产物路径（可能是多个，逗号分隔）。 */
  artifact: string;
  requestedAt: number;
}

export interface ApprovalDecision {
  taskId: string;
  decision: "approve" | "reject";
  /** reject 必须给理由：没有理由的打回等于让人再猜一次。 */
  feedback?: string;
  at: number;
}

export interface ApprovalFile {
  version: 1;
  pending: ApprovalRequest[];
  /** 只留最近这些决定，够追溯就行。 */
  decided: ApprovalDecision[];
}

export const MAX_DECIDED_APPROVALS = 50;

export function approvalPath(cwd: string): string {
  return join(cwd, ".pi", "approvals.json");
}

function emptyFile(): ApprovalFile {
  return { version: 1, pending: [], decided: [] };
}

export function readApprovals(cwd: string): ApprovalFile {
  const file = approvalPath(cwd);
  if (!existsSync(file)) return emptyFile();
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<ApprovalFile>;
    const pending = Array.isArray(raw.pending)
      ? raw.pending
          .map((item) => ({
            taskId: String(item?.taskId ?? "").trim(),
            reason: String(item?.reason ?? ""),
            artifact: String(item?.artifact ?? ""),
            requestedAt: Number(item?.requestedAt ?? 0),
          }))
          .filter((item) => item.taskId.length > 0)
      : [];
    const decided = Array.isArray(raw.decided)
      ? raw.decided
          .map((item) => ({
            taskId: String(item?.taskId ?? "").trim(),
            decision: item?.decision === "reject" ? ("reject" as const) : ("approve" as const),
            ...(typeof item?.feedback === "string" && item.feedback.trim() ? { feedback: item.feedback.trim() } : {}),
            at: Number(item?.at ?? 0),
          }))
          .filter((item) => item.taskId.length > 0)
      : [];
    return { version: 1, pending, decided: decided.slice(-MAX_DECIDED_APPROVALS) };
  } catch {
    // 审批文件坏了就当没有待批：宁可多问一次人，不能把 loop 永久卡死。
    return emptyFile();
  }
}

export function writeApprovals(cwd: string, file: ApprovalFile): void {
  const path = approvalPath(cwd);
  mkdirSync(dirname(path), { recursive: true });
  const temp = path + ".tmp";
  writeFileSync(temp, JSON.stringify({ ...file, version: 1, decided: file.decided.slice(-MAX_DECIDED_APPROVALS) }, null, 2) + "\n", "utf8");
  renameSync(temp, path);
}

/** 挂一个待批请求。同一个任务重复挂只留一条（后到的覆盖，理由更新）。 */
export function requestApproval(cwd: string, request: Omit<ApprovalRequest, "requestedAt"> & { requestedAt?: number }): ApprovalFile {
  const file = readApprovals(cwd);
  const entry: ApprovalRequest = {
    taskId: request.taskId,
    reason: request.reason,
    artifact: request.artifact,
    requestedAt: request.requestedAt ?? Date.now(),
  };
  const next: ApprovalFile = {
    ...file,
    pending: [...file.pending.filter((item) => item.taskId !== entry.taskId), entry],
  };
  writeApprovals(cwd, next);
  return next;
}

export function pendingApprovals(cwd: string): ApprovalRequest[] {
  return readApprovals(cwd).pending;
}

export function pendingApprovalTaskIds(cwd: string): string[] {
  return readApprovals(cwd).pending.map((item) => item.taskId);
}

export type DecisionOutcome =
  | { ok: true; wasPending: boolean; feedback?: string }
  | { ok: false; reason: string };

/**
 * 做一个决定。没有待批请求也允许 —— 人可能比 loop 先看到问题，提前批也不算错。
 */
export function decideApproval(
  cwd: string,
  taskId: string,
  decision: "approve" | "reject",
  feedback?: string,
): DecisionOutcome {
  const text = (feedback ?? "").trim();
  if (decision === "reject" && !text) {
    return { ok: false, reason: "打回必须写理由：没有理由的打回等于让人再猜一次" };
  }
  const file = readApprovals(cwd);
  const wasPending = file.pending.some((item) => item.taskId === taskId);
  const next: ApprovalFile = {
    ...file,
    pending: file.pending.filter((item) => item.taskId !== taskId),
    decided: [
      ...file.decided,
      { taskId, decision, ...(text ? { feedback: text } : {}), at: Date.now() },
    ].slice(-MAX_DECIDED_APPROVALS),
  };
  writeApprovals(cwd, next);
  return { ok: true, wasPending, ...(text ? { feedback: text } : {}) };
}

/** 这个任务最近一次批复是什么。没有就 null。 */
export function lastDecision(cwd: string, taskId: string): ApprovalDecision | null {
  const decided = readApprovals(cwd).decided.filter((item) => item.taskId === taskId);
  return decided.length > 0 ? decided[decided.length - 1] : null;
}

/**
 * 已经批过了吗。
 *
 * 少了这一条，契约写死 `approval: human` 的任务每通过一次就要再问一次人 ——
 * 门会变成死循环（批复 → 重跑 → 又停下要批复）。批过就是批过。
 */
export function wasApproved(cwd: string, taskId: string): boolean {
  return lastDecision(cwd, taskId)?.decision === "approve";
}

/**
 * 这个任务要不要人批。契约里写 `"approval": "human"`（顶层或切片）就要。
 *
 * 为什么放在契约里而不是计划里：谁需要看是任务的性质，跟调度顺序无关；
 * 而且契约已经承载了 brief / verify / artifacts，人审属于同一类判据声明。
 */
export function requiresHumanApproval(cwd: string, taskId: string): boolean {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(taskId)) return false;
  const file = join(cwd, ".pi", "tasks", taskId, "contract.json");
  if (!existsSync(file)) return false;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as { approval?: unknown; slices?: unknown };
    if (String(raw.approval ?? "").trim().toLowerCase() === "human") return true;
    if (!Array.isArray(raw.slices)) return false;
    return raw.slices.some((slice) => String((slice as { approval?: unknown } | null)?.approval ?? "").trim().toLowerCase() === "human");
  } catch {
    return false;
  }
}
