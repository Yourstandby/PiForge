/**
 * Skill 统计日志的唯一写入口。
 *
 * 位置是**用户级**而不是项目级：worker 在 worktree 里跑，如果写 worktree 的 .pi，
 * 任务结束 worktree 被清掉，统计就丢了。所以统一写到 getAgentDir()/skill-reads.jsonl，
 * 每行带 cwd，面板读的时候按项目过滤。
 *
 * append-only：worker 与 Host 是两个进程，读-改-写会互相覆盖，追加不会。
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "./sdk-adapter.ts";

export const SKILL_STATS_LOG = "skill-reads.jsonl";

export function skillStatsLogPath(): string {
  return join(getAgentDir(), SKILL_STATS_LOG);
}

function append(line: Record<string, unknown>, targetPath?: string): void {
  try {
    const file = targetPath || skillStatsLogPath();
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, JSON.stringify(line) + "\n", "utf8");
  } catch {
    // 统计失败不该影响工具调用，也不该影响任务收尾。
  }
}

export interface SkillReadInput {
  name: string;
  task?: string;
  cwd?: string;
  at?: number;
  /** 仅测试注入；生产走 skillStatsLogPath()。 */
  logPath?: string;
}

export interface SkillOutcomeInput {
  task: string;
  cwd?: string;
  ok: boolean;
  at?: number;
  logPath?: string;
}

export function appendSkillRead(input: SkillReadInput): void {
  if (!input.name) return;
  append(
    { kind: "read", name: input.name, task: input.task ?? "", cwd: input.cwd ?? "", at: input.at ?? Date.now() },
    input.logPath,
  );
}

export function appendSkillOutcome(input: SkillOutcomeInput): void {
  if (!input.task) return;
  append(
    { kind: "outcome", task: input.task, cwd: input.cwd ?? "", ok: input.ok === true, at: input.at ?? Date.now() },
    input.logPath,
  );
}
