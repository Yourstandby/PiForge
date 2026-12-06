/**
 * 每任务的会话史（append-only）—— 跨 run 唯一还活着的"当时到底发生了什么"。
 *
 * 为什么不放内存：驱动崩了、人被叫走、换个会话接手，内存里的失败原文就没了，
 * 下一个 worker 只能从零开始猜。cowork-forge 每迭代一份 session_history.jsonl，
 * 这里落到任务级：`.pi/tasks/<id>/session.jsonl`（跟着契约走，归档时一起带走）。
 *
 * 为什么只留尾部：判据是命令输出，日志是给下一个 worker 看的上下文。全量回放会把
 * 上一轮的噪声重新灌进这一轮的 token。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { FailureNote } from "./worker-task-text.ts";

export interface SessionRecord {
  at: number;
  event: "dispatch" | "verify" | "failed";
  attempt: number;
  retryMode?: string | null;
  ok?: boolean;
  fingerprint?: string;
  /** 输出尾部（已截断）。 */
  tail?: string;
  /** 这次派活带上的反馈（原文），用来回答"有没有真的喂进去"。 */
  feedback?: string[];
  skills?: string[];
  report?: string;
}

export const MAX_SESSION_TAIL_CHARS = 2000;

const TASK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function sessionLogPath(cwd: string, taskId: string): string | null {
  if (!TASK_ID_PATTERN.test(taskId)) return null;
  return join(cwd, ".pi", "tasks", taskId, "session.jsonl");
}

export function appendSessionRecord(cwd: string, taskId: string, record: Omit<SessionRecord, "at"> & { at?: number }): void {
  const path = sessionLogPath(cwd, taskId);
  if (!path) return;
  try {
    mkdirSync(dirname(path), { recursive: true });
    const entry: SessionRecord = {
      at: record.at ?? Date.now(),
      event: record.event,
      attempt: Math.max(1, Math.trunc(record.attempt)),
      ...(record.retryMode === undefined ? {} : { retryMode: record.retryMode }),
      ...(record.ok === undefined ? {} : { ok: record.ok }),
      ...(record.fingerprint ? { fingerprint: record.fingerprint } : {}),
      ...(record.tail ? { tail: record.tail.slice(-MAX_SESSION_TAIL_CHARS) } : {}),
      ...(record.feedback && record.feedback.length > 0 ? { feedback: [...record.feedback] } : {}),
      ...(record.skills && record.skills.length > 0 ? { skills: [...record.skills] } : {}),
      ...(record.report ? { report: record.report.slice(0, 600) } : {}),
    };
    appendFileSync(path, JSON.stringify(entry) + "\n", "utf8");
  } catch {
    // 会话史是上下文，不是判据：写不进去不能让任务失败。
  }
}

export function readSession(cwd: string, taskId: string, limit = 20): SessionRecord[] {
  const path = sessionLogPath(cwd, taskId);
  if (!path || !existsSync(path)) return [];
  const records: SessionRecord[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const text = line.trim();
    if (!text) continue;
    try {
      const raw = JSON.parse(text) as Partial<SessionRecord>;
      const attempt = Number(raw.attempt ?? 1) || 1;
      const event = raw.event;
      if (event !== "dispatch" && event !== "verify" && event !== "failed") continue;
      records.push({
        at: Number(raw.at ?? 0),
        event,
        attempt,
        ...(raw.ok === undefined ? {} : { ok: raw.ok === true }),
        ...(typeof raw.fingerprint === "string" ? { fingerprint: raw.fingerprint } : {}),
        ...(typeof raw.tail === "string" ? { tail: raw.tail } : {}),
        ...(Array.isArray(raw.feedback) ? { feedback: raw.feedback.map(String) } : {}),
        ...(Array.isArray(raw.skills) ? { skills: raw.skills.map(String) } : {}),
      });
    } catch {
      // 坏行跳过，不影响其它记录。
    }
  }
  return records.slice(-Math.max(1, limit));
}

/**
 * 从会话史里恢复"上次失败的样子"，供本次 run 的派活文本直接用。
 *
 * 只取明确带指纹的失败记录：崩溃一次不算失败（那份归 crash 计数），
 * 没有指纹的记录回答不了"是不是同一个错"。
 */
export function seedFailures(cwd: string, taskIds: readonly string[]): Map<string, FailureNote[]> {
  const out = new Map<string, FailureNote[]>();
  for (const taskId of taskIds) {
    const notes: FailureNote[] = [];
    for (const record of readSession(cwd, taskId, 12)) {
      if (record.event === "dispatch") continue;
      if (record.ok === true) continue;
      if (!record.fingerprint) continue;
      notes.push({
        attempt: record.attempt,
        fingerprint: record.fingerprint,
        outputTail: record.tail ?? "",
      });
    }
    if (notes.length > 0) out.set(taskId, notes.slice(-3));
  }
  return out;
}
