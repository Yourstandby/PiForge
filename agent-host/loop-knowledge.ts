/**
 * loop 的知识线 —— 让后一个任务不重复前一个任务的探索成本。
 *
 * 与 feedback 的区别：feedback 是"这一轮没过、要改什么"，只活到下一轮派活；
 * knowledge 是"已经确认过的事实"，活到项目结束，跨任务复用。
 *
 * 为什么落在 `.pi/knowledge.jsonl` 而不是 LTM：LTM 是跨项目的长期记忆（走 http/sqlite
 * 后端、有召回打分），这里要的是**本项目的、按时间、只追加**的一段上下文。混进 LTM
 * 会把一个确定性的调度输入变成一次带打分的检索，可复现性就没了。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface KnowledgeNote {
  taskId: string;
  /** 第几次尝试才通过：让后面的人知道这条经验是不是换过脑才拿到。 */
  attempt: number;
  /** 一句话结论（worker 报告或命令摘要）。 */
  summary: string;
  commands: string[];
  at: number;
}

/** 默认给下一个任务带几条。带太多等于把历史全塞进上下文。 */
export const DEFAULT_KNOWLEDGE_LIMIT = 5;
export const MAX_KNOWLEDGE_SUMMARY_CHARS = 600;

export function knowledgePath(cwd: string): string {
  return join(cwd, ".pi", "knowledge.jsonl");
}

export function appendKnowledge(cwd: string, note: Omit<KnowledgeNote, "at"> & { at?: number }): void {
  const path = knowledgePath(cwd);
  mkdirSync(dirname(path), { recursive: true });
  const entry: KnowledgeNote = {
    taskId: note.taskId,
    attempt: Math.max(1, Math.trunc(note.attempt)),
    summary: note.summary.trim().slice(0, MAX_KNOWLEDGE_SUMMARY_CHARS),
    commands: [...note.commands],
    at: note.at ?? Date.now(),
  };
  appendFileSync(path, JSON.stringify(entry) + "\n", "utf8");
}

export function loadKnowledge(cwd: string, limit = DEFAULT_KNOWLEDGE_LIMIT): KnowledgeNote[] {
  const path = knowledgePath(cwd);
  if (!existsSync(path)) return [];
  const notes: KnowledgeNote[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const text = line.trim();
    if (!text) continue;
    try {
      const raw = JSON.parse(text) as Partial<KnowledgeNote>;
      const taskId = String(raw.taskId ?? "").trim();
      if (!taskId) continue;
      notes.push({
        taskId,
        attempt: Number(raw.attempt ?? 1) || 1,
        summary: String(raw.summary ?? "").trim(),
        commands: Array.isArray(raw.commands) ? raw.commands.map(String) : [],
        at: Number(raw.at ?? 0),
      });
    } catch {
      // 单行坏了不丢整段历史：知识是加分项，不是判据。
    }
  }
  return notes.slice(-Math.max(1, limit));
}

/** 已有知识翻成派活文本里的一段。空知识返回空数组（不占上下文）。 */
export function renderKnowledge(notes: readonly KnowledgeNote[]): string[] {
  const usable = notes.filter((note) => note.summary.length > 0 || note.taskId.length > 0);
  if (usable.length === 0) return [];
  const lines = ["这个项目里已经完成的部分（只读事实，别重做）："];
  for (const note of usable) {
    const attempt = note.attempt > 1 ? `（第 ${note.attempt} 轮才通过）` : "";
    lines.push("- " + note.taskId + attempt + "：" + (note.summary || "已通过验收"));
    if (note.commands.length > 0) lines.push("  验收命令：" + note.commands.join(" / ").slice(0, 200));
  }
  return lines;
}

/** 一个任务的"结论"从哪来：worker 报告优先，没有就用命令摘要。 */
export function summarizeCompletion(input: {
  taskId: string;
  attempt: number;
  commands: readonly string[];
  report?: string | null;
}): string {
  const report = (input.report ?? "").trim();
  if (report) return report.slice(0, MAX_KNOWLEDGE_SUMMARY_CHARS);
  const commands = input.commands.filter((command) => command.trim()).join(" / ");
  return commands ? "已通过：" + commands : "已通过验收";
}
