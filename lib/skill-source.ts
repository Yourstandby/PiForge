/**
 * 技能来源识别。npm 包常装在 ~/.pi/agent/npm/node_modules 下，路径里带 .pi，
 * 所以必须先判 package/node_modules，否则会被误当成项目级技能（origin=pi），
 * 进而被套上只针对 .pi/skills 的准入与 stale 判定，面板里挂满改不掉的红字。
 */
export type SkillOrigin = "agents" | "pi" | "package" | "other";

export function describeSkillSource(
  baseDir: string,
  source: string | undefined,
  scope: "global" | "project",
): { scope: "global" | "project"; origin: SkillOrigin } {
  const dir = String(baseDir ?? "").toLowerCase();
  if (source === "package" || source === "npm" || /[\\/]node_modules[\\/]/.test(dir)) {
    return { scope, origin: "package" };
  }
  if (/[\\/]\.agents([\\/]|$)/.test(dir)) return { scope, origin: "agents" };
  // 只有项目级 .pi/skills 才套三硬准入；全局 ~/.pi/agent/skills 也带 .pi，
  // 但它是用户级技能目录，不能判成 pi。
  if (scope === "project" && /[\\/]\.pi([\\/]|$)/.test(dir)) return { scope, origin: "pi" };
  return { scope, origin: "other" };
}
