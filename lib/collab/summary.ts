/**
 * 一行摘要：流里每条记录只留一句话，全文走「详情」。
 *
 * 20 字是刻意的：看板要能一眼扫完一屏，摘要的作用是"提醒这条讲什么"，
 * 不是"少读一点"。所以先剥掉 markdown 记号和代码围栏，再取第一句，
 * 超长硬切加省略号 —— 不要试图在中间找断句，那会产出半截子句。
 */
const SUMMARY_MAX = 20;

/** 「结论：」「已修」「完成」这类引导词不承载信息，摘要是给扫一眼的人看的。 */
const LEAD_IN = /^\s*(结论|小结|总结|进展|进展汇报|结果|汇报)\s*[：:]\s*/;
/* 只在后面紧跟标点/换行/结尾时才算引导词："完成率 80%" 不能把"完成"吃掉。 */
const LEAD_VERB = /^\s*(已修|已改|已完成|完成了|完成|搞定|修好了)(?=$|[，,、：:\s])[，,、]?\s*/;

export function summarize(text: string, max = SUMMARY_MAX): string {
  const plain = strip(text);
  for (const raw of plain.split("\n")) {
    if (!raw.trim()) continue;
    const sentence = raw.split(/(?<=[。！？；!?;])/)[0] ?? raw;
    /* 整行都是引导词（「完成」「结论：」）时摘出来是空的，换下一行。 */
    const line = clip(sentence || raw, max);
    if (line) return line;
  }
  return "";
}

/**
 * 这条记录要人做什么 —— 汇报的第二半。
 *
 * 规则很土但够用：扫全文找带「需要 / 请你 / 待你 / 确认 / 决定 / 批准 / 是否」的句子，
 * 有就摘出来，没有就算了（大部分轮次是纯汇报，硬凑一句"无需操作"只是噪音）。
 */
export function askOf(text: string): string | null {
  const plain = strip(text);
  const marker = /(需要你|请你|待你|确认|决定|批准|是否|要我|请补|等你)/;
  for (const sentence of plain.split(/(?<=[。！？；!?;])/)) {
    const at = sentence.search(marker);
    if (at < 0) continue;
    /* 从句中标记处截断：「跑完了，是否继续」只留「是否继续」。 */
    const hit = sentence.slice(at).trim();
    if (hit) return clip(hit, 24);
  }
  return null;
}

function clip(raw: string, max: number): string {
  const line = raw.replace(LEAD_IN, "").replace(LEAD_VERB, "").replace(/\s+/g, " ").trim();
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
