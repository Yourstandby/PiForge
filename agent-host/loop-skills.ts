/**
 * 技能匹配 —— 派活时把"这个项目里已有的做法"挂到任务上。
 *
 * cowork-forge 按 stage 静态绑定 skill；这里按任务 brief 做关键词匹配。
 * 为什么不用模型挑：挑技能发生在派活前，那时唯一的判据就是 brief 的文本，
 * 用模型等于把一次确定性的选择变成一次带随机性的调用，而这活本来就不需要推理。
 *
 * 三条边界：
 *   1. 匹配不上就不挂 —— 挂一个不相关的技能比不挂更贵（它会改变 worker 的做法）；
 *   2. 最多 3 个 —— 技能说明本身就有几百字，挂多了把 brief 挤没；
 *   3. 只描述"有什么、在哪"，不复制技能正文 —— 正文让 worker 自己 read。
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

export interface SkillNote {
  name: string;
  description: string;
  /** SKILL.md 的相对/绝对路径。 */
  path: string;
}

export const MAX_MATCHED_SKILLS = 3;

/** 从 SKILL.md 头部读 name/description（YAML-ish，不引依赖）。 */
export function parseSkillHeader(content: string, fallbackName: string): { name: string; description: string } {
  const nameMatch = /^name\s*:\s*(.+)$/m.exec(content);
  const descriptionMatch = /^description\s*:\s*([\s\S]*?)(?:\n[a-zA-Z_-]+\s*:|\n---)/m.exec(content);
  const name = (nameMatch?.[1] ?? fallbackName).trim().replace(/^["']|["']$/g, "");
  const description = (descriptionMatch?.[1] ?? "").replace(/\s+/g, " ").trim().replace(/^["']|["']$/g, "");
  return { name, description };
}

/** 扫描一个技能根目录（`<root>/<name>/SKILL.md`）。 */
export function scanSkillDir(dir: string): SkillNote[] {
  if (!existsSync(dir)) return [];
  const notes: SkillNote[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = join(dir, entry.name, "SKILL.md");
    if (!existsSync(file)) continue;
    try {
      const header = parseSkillHeader(readFileSync(file, "utf8"), entry.name);
      notes.push({ name: header.name, description: header.description, path: file });
    } catch {
      // 单个技能读不出来不该影响别的
    }
  }
  return notes;
}

export function skillRoots(cwd: string, agentDir?: string): string[] {
  const roots = [join(cwd, ".pi", "skills"), join(cwd, ".agents", "skills")];
  if (agentDir) roots.push(join(agentDir, "skills"));
  return roots;
}

export function allSkills(cwd: string, agentDir?: string): SkillNote[] {
  const seen = new Set<string>();
  const notes: SkillNote[] = [];
  for (const root of skillRoots(cwd, agentDir)) {
    for (const note of scanSkillDir(root)) {
      if (seen.has(note.name)) continue;
      seen.add(note.name);
      notes.push(note);
    }
  }
  return notes;
}

function tokens(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fff]+/)
    .map((token) => token.trim())
    .filter((token) => token.length >= 2);
}

/**
 * 按 brief 给技能打分：技能名命中权重最高，描述里的词命中算 1 分，中文按子串算。
 * 0 分不挂。
 */
export function matchSkills(brief: string, skills: readonly SkillNote[], limit = MAX_MATCHED_SKILLS): SkillNote[] {
  const haystack = brief.toLowerCase();
  const briefTokens = new Set(tokens(brief));
  const scored: Array<{ note: SkillNote; score: number }> = [];
  for (const note of skills) {
    let score = 0;
    const name = note.name.toLowerCase();
    if (name.length >= 2 && haystack.includes(name)) score += 3;
    for (const token of tokens(note.name)) if (briefTokens.has(token)) score += 2;
    for (const token of tokens(note.description)) if (briefTokens.has(token)) score += 1;
    if (score > 0) scored.push({ note, score });
  }
  scored.sort((left, right) => right.score - left.score);
  return scored.slice(0, Math.max(0, limit)).map((item) => item.note);
}

/** 渲染成任务文本里的一段。只说"有什么、在哪"，正文自己 read。 */
export function renderSkills(notes: readonly SkillNote[]): string[] {
  if (notes.length === 0) return [];
  const lines = ["这个仓库里已有相关技能（要用的自己 read，别凭名字猜内容）："];
  for (const note of notes) {
    const description = note.description || "（无描述）";
    lines.push("- " + note.name + "：" + description.slice(0, 160) + "（" + note.path + "）");
  }
  return lines;
}
