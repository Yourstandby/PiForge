/**
 * loop 的只读状态快照 —— 面板要看的就两样：迭代到第几轮、每个任务最近一轮怎么样。
 *
 * 为什么单独一个读口而不是让 UI 直接读文件：UI 是浏览器进程，拿不到本地路径的
 * 文件系统权限；而且"哪些字段可以外露"是一条要守卫的边界（比如不把整份 session.jsonl
 * 原样吐给前端）。
 */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { readIterations, type IterationLedger } from "./loop-iteration.ts";
import { pendingApprovalTaskIds } from "./approval-gate.ts";
import { readSession, type SessionRecord } from "./loop-session-log.ts";

export interface TaskRoundSummary {
  taskId: string;
  rounds: number;
  lastEvent: SessionRecord["event"] | null;
  lastOk: boolean | null;
  lastFingerprint: string | null;
  /** 上一轮匹配到的技能名（从 session 的 skills 段落里抽出来的）。 */
  skills: string[];
}

export interface LoopStatus {
  iteration: IterationLedger;
  tasks: TaskRoundSummary[];
  /** 挂着人审门、在等人批的任务 id（标签栏的 Loop 按钮靠它提示"有你的事"）。 */
  pendingApprovals: string[];
}

const TASK_DIR = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

function skillNames(lines: readonly string[] | undefined): string[] {
  if (!lines || lines.length === 0) return [];
  const names: string[] = [];
  for (const line of lines) {
    const match = /^-\s+([^：:]+)[：:]/.exec(line.trim());
    if (match) names.push(match[1].trim());
  }
  return names;
}

export function readTaskSummaries(cwd: string, limit = 3): TaskRoundSummary[] {
  const tasksDir = join(cwd, ".pi", "tasks");
  if (!existsSync(tasksDir)) return [];
  const out: TaskRoundSummary[] = [];
  for (const entry of readdirSync(tasksDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !TASK_DIR.test(entry.name)) continue;
    const records = readSession(cwd, entry.name, 40);
    if (records.length === 0) continue;
    const last = records[records.length - 1];
    const dispatches = records.filter((record) => record.event === "dispatch");
    const lastDispatch = dispatches[dispatches.length - 1];
    out.push({
      taskId: entry.name,
      rounds: Math.max(1, dispatches.length),
      lastEvent: last.event,
      lastOk: last.ok ?? null,
      lastFingerprint: last.fingerprint ?? null,
      skills: skillNames(lastDispatch?.skills).slice(0, limit),
    });
  }
  out.sort((left, right) => left.taskId.localeCompare(right.taskId));
  return out;
}

export function readLoopStatus(cwd: string): LoopStatus {
  return { iteration: readIterations(cwd), tasks: readTaskSummaries(cwd), pendingApprovals: pendingApprovalTaskIds(cwd) };
}
