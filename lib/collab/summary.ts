/**
 * 一行摘要：流里每条记录只留一句话，全文走「详情」。
 *
 * 20 字是刻意的：看板要能一眼扫完一屏，摘要的作用是"提醒这条讲什么"，
 * 不是"少读一点"。所以先剥掉 markdown 记号和代码围栏，再取第一句，
 * 超长硬切加省略号 —— 不要试图在中间找断句，那会产出半截子句。
 */
const SUMMARY_MAX = 20;

export function summarize(text: string, max = SUMMARY_MAX): string {
  const plain = strip(text);
  const firstLine = plain.split("\n").find((line) => line.trim().length > 0) ?? "";
  const sentence = firstLine.split(/(?<=[。！？；!?;])/)[0] ?? firstLine;
  const line = (sentence || firstLine).replace(/\s+/g, " ").trim();
  if (line.length <= max) return line;
  return line.slice(0, max).replace(/[\s，,、]+$/, "") + "…";
}

/** 去掉 markdown 记号：标题井号、列表符号、强调符号、行内反引号、链接。 */
function strip(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s{0,3}[-*+]\s+/gm, "")
    .replace(/^\s{0,3}>\s?/gm, "")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\*\*([^*]*)\*\*/g, "$1")
    .replace(/__([^_]*)__/g, "$1")
    .replace(/^\s*[-*_]{3,}\s*$/gm, " ")
    .trim();
}
