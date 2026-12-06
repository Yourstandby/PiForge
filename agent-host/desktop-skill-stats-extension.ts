/**
 * Skill 读统计：只记「.pi/skills/<name>/SKILL.md 被 read 过」这一个客观事实。
 *
 * 为什么不在这里记「生效」：读一次不等于起作用。归因需要任务结果，由 orchestrator
 * 在 worker 收尾时同一条日志里追加 outcome 事件（见 skill-stats-store.ts）。
 *
 * task / cwd 从 orchestrator 注入的环境变量取，这样 worker 在 worktree 里跑也能
 * 把事件归到正确的主仓库上。
 */
import type { ExtensionAPI, ExtensionFactory, InlineExtension } from "./sdk-adapter.ts";
import { skillNameFromPath } from "../lib/skill-health.ts";
import { appendSkillRead } from "./skill-stats-store.ts";

export const SKILL_READ_LOG = "skill-reads.jsonl";

export interface SkillStatsRecorder {
  record: (name: string) => void;
}

export function createSkillStatsRecorder(options?: {
  task?: string;
  cwd?: string;
  now?: () => number;
  logPath?: string;
}): SkillStatsRecorder {
  const task = options?.task ?? process.env.PIFORGE_TASK_ID ?? "";
  const cwd = options?.cwd ?? process.env.PIFORGE_TASK_CWD ?? process.cwd();
  const now = options?.now ?? (() => Date.now());
  return {
    record(name: string) {
      appendSkillRead({ name, task, cwd, at: now(), ...(options?.logPath ? { logPath: options.logPath } : {}) });
    },
  };
}

export function createDesktopSkillStatsFactory(options?: {
  task?: string;
  cwd?: string;
  now?: () => number;
  logPath?: string;
  recorder?: SkillStatsRecorder;
}): ExtensionFactory {
  const recorder = options?.recorder ?? createSkillStatsRecorder(options);
  return (pi: ExtensionAPI) => {
    pi.on("tool_execution_start", (event) => {
      if (event.toolName !== "read") return;
      const args = event.args as { path?: unknown } | undefined;
      const name = skillNameFromPath(args?.path);
      if (!name) return;
      recorder.record(name);
    });
  };
}

export function desktopSkillStatsInlineExtension(options?: {
  cwd?: string;
  now?: () => number;
}): InlineExtension {
  return {
    name: "desktop-skill-stats",
    factory: createDesktopSkillStatsFactory(options),
  };
}
