/**
 * 「当前生效的技能」：读日志里最近被读过的几个。
 *
 * 读日志是跨会话、跨项目的（见 lib/skill-health.ts），所以这只能算近似 ——
 * 面板要的是"最近在用的几招"，不是精确的"本次会话加载了哪些"。
 */
export interface ActiveSkillLike {
  name: string;
  health?: { state?: string; lastReadAt?: number };
}

export function topActiveSkills<T extends ActiveSkillLike>(skills: readonly T[], limit = 3): T[] {
  return skills
    .filter((skill) => skill.health?.state === "active" && (skill.health.lastReadAt ?? 0) > 0)
    .sort((a, b) => (b.health?.lastReadAt ?? 0) - (a.health?.lastReadAt ?? 0))
    .slice(0, limit);
}
