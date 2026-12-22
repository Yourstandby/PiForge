/**
 * composer 里认上下文 chip（`@文件` / `$技能` / 行首 `/命令`）。
 *
 * 抽成纯函数放在 lib：chip 的"认哪些 token"是可以直接跑测试的逻辑，
 * 和怎么画、什么颜色无关。
 */
export type ContextChipKind = "file" | "skill" | "command";

export interface ContextChipItem {
  kind: ContextChipKind;
  /** 去掉前缀的显示文本（文件名 / 技能名 / 命令名）。 */
  label: string;
  /** 原文里的完整片段，删的时候按它精确摘掉。 */
  raw: string;
  /** 在原文里的起始下标（不含前面的空白/换行）。 */
  index: number;
}

export function parseContextChips(text: string): ContextChipItem[] {
  const items: ContextChipItem[] = [];
  /** 前缀（空白/行首）吃掉，raw 只留 token 本身，删除时按它精确摘掉。 */
  const scan = (pattern: RegExp, kind: ContextChipKind) => {
    for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
      const label = match[2];
      if (!label) continue;
      items.push({
        kind,
        label,
        raw: match[0].slice(match[1].length),
        index: match.index + match[1].length,
      });
    }
  };
  scan(/(^|\s)@([^\s@]+)/gu, "file");
  scan(/(^|\s)\$([\w:.-]+)/gu, "skill");
  // `/` 只在行首才算命令：正文中间的 / 多半是路径或网址。
  scan(/(^|\n)\/([\w-]+)/gu, "command");
  return items.sort((a, b) => a.index - b.index);
}

/** 摘掉一个 chip：按位置切，不按文本替换，免得删掉同名的第二处。 */
export function removeContextChip(text: string, chip: ContextChipItem): string {
  return text.slice(0, chip.index) + text.slice(chip.index + chip.raw.length);
}

/**
 * 把"已经写完"的 @文件 / $技能 / 行首 /命令 从草稿里摘出来交给 chip。
 * @文件 / $技能 到结尾就算写完；`/` 命令必须紧跟空白才算写完 ——
 * 否则刚在 `/` 后输入筛选文字的第一个字符就会被吸成 chip，输入框变空、斜杠菜单关闭。
 */
export function absorbContextChips(next: string): { text: string; chips: ContextChipItem[] } {
  const done = parseContextChips(next).filter((chip) => {
    const after = next.slice(chip.index + chip.raw.length);
    if (chip.kind === "command") return /^\s/u.test(after);
    return after.length === 0 || /^\s/u.test(after);
  });
  if (done.length === 0) return { text: next, chips: [] };
  let text = next;
  for (const chip of [...done].reverse()) text = removeContextChip(text, chip);
  return { text: text.replace(/[ \t]{2,}/gu, " "), chips: done };
}
