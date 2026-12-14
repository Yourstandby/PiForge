/**
 * 「本会话加载了哪些技能」——从会话里存下来的 system prompt 段落认出来。
 *
 * pi 把**可用**技能列在 `sections.skills`（只有名字 + 描述），真正被加载的技能会以
 * **该技能名作为 section 的 key** 注入正文（比如 `sections.ponytail` 就是那 2882 字）。
 * 于是判据是：名字出现在 `sections.skills` 里，同时 sections 顶层有同名键。
 */
export function skillNamesFromSection(text: unknown): string[] {
  const names = [...String(text ?? "").matchAll(/<name>([^<]+)<\/name>/gu)].map((match) => match[1].trim());
  return [...new Set(names.filter(Boolean))];
}

export function loadedSkillNames(
  sections: Record<string, unknown> | null | undefined,
  available: Iterable<string>,
): string[] {
  if (!sections) return [];
  const keys = new Set(Object.keys(sections));
  return [...available].filter((name) => keys.has(name)).sort((a, b) => a.localeCompare(b));
}
