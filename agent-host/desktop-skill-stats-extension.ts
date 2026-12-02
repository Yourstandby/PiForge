/**
 * Skill 读统计：只记「.pi/skills/<name>/SKILL.md 被 read 过」这一个客观事实。
 *
 * 为什么不记「生效」：读一次不等于起作用，归因需要任务结果（闸门是否通过），
 * 那部分由 orchestrator 完成后写入。这里宁可显示 0/7，也不编造 3/7。
 *
 * 写盘用 append-only 的 jsonl，不做读-改-写 —— 多个 worker 并发时不会互相覆盖。
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionFactory, InlineExtension } from "./sdk-adapter.ts";
import { skillNameFromPath } from "../lib/skill-health.ts";

export const SKILL_READ_LOG = join(".pi", "skill-reads.jsonl");

export interface SkillStatsRecorder {
  record: (name: string, at: number) => void;
}

export function createSkillStatsRecorder(options?: {
  cwd?: string;
  now?: () => number;
}): SkillStatsRecorder {
  const cwd = options?.cwd ?? process.cwd();
  const now = options?.now ?? (() => Date.now());
  const file = join(cwd, SKILL_READ_LOG);
  return {
    record(name: string, at: number) {
      try {
        mkdirSync(dirname(file), { recursive: true });
        appendFileSync(file, JSON.stringify({ name, at: at || now() }) + "\n", "utf8");
      } catch {
        // 统计失败不该影响工具调用本身。
      }
    },
  };
}

export function createDesktopSkillStatsFactory(options?: {
  cwd?: string;
  now?: () => number;
  recorder?: SkillStatsRecorder;
}): ExtensionFactory {
  const recorder = options?.recorder ?? createSkillStatsRecorder(options);
  return (pi: ExtensionAPI) => {
    pi.on("tool_execution_start", (event) => {
      if (event.toolName !== "read") return;
      const args = event.args as { path?: unknown } | undefined;
      const name = skillNameFromPath(args?.path);
      if (!name) return;
      recorder.record(name, options?.now ? options.now() : Date.now());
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
