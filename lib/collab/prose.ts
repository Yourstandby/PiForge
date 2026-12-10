/**
 * 消息正文的渲染前规范化。
 *
 * 为什么会需要：Agent 写板时习惯把「三步走」压成一段散文 ——
 * `排布原则：… 具体三步：1) 铺地基 … 2) 能并行的 … 3) 留一条收口任务 …`
 * 四百字挤成一个段落，列表结构全藏在标点里，读者得自己数编号。
 *
 * 这里只做一件事：把「同一段里连续递增的 1) 2) 3)」还原成真正的有序列表，
 * 交给 Markdown 渲染。单处编号不动（正文里引用「见 2) 条」不能被拆散），
 * 代码块 / 表格 / 已有的列表和引用一律原样放过 —— 那些块里的数字是有含义的。
 */

/** 已是结构化内容：不要再动它的换行。 */
export function isStructured(block: string): boolean {
  const first = block.trimStart();
  if (first.startsWith("```") || first.startsWith("~~~")) return true;
  if (/^#{1,6}\s/.test(first)) return true;
  if (/^\s*>/.test(block)) return true;
  if (/^\s*(?:[-*+]|\d+\.)\s/.test(block)) return true;
  /* 表格：首行带竖线，且第二行是 |---| 分隔。 */
  const lines = block.split("\n");
  if (lines.length > 1 && lines[0].includes("|") && /^\s*\|?[\s:-]*-[\s:|-]*$/.test(lines[1] ?? "")) return true;
  return false;
}

/** 编号处的分隔符：中文里编号常紧跟逗号、分号或空格。 */
const NUMBER_AT = /(^|[\s，。；：、,;:])(\d{1,2})[)）]\s*/g;

/**
 * 把一段「结论 + 内联编号」变成「结论 + 有序列表」。
 * 只认连续递增的编号（1,2,3 / 5,6,7），否则原样返回。
 */
function splitNumbering(block: string): string {
  const hits = [...block.matchAll(NUMBER_AT)];
  if (hits.length < 2) return block;
  const nums = hits.map((hit) => Number(hit[2]));
  for (let i = 1; i < nums.length; i += 1) {
    if (nums[i] !== nums[i - 1] + 1) return block;
  }

  /* 每个编号项的切点：编号文字前的位置，到下一个编号之前。 */
  const starts = hits.map((hit) => hit.index! + hit[1].length);
  const lead = block.slice(0, starts[0]).trim().replace(/[，,；;：:]$/, "");
  const items = starts.map((start, i) => {
    const bodyStart = start + hits[i][0].length - hits[i][1].length;
    const end = i + 1 < starts.length ? starts[i + 1] : block.length;
    return block
      .slice(bodyStart, end)
      .trim()
      .replace(/[，,；;。]$/, "");
  });
  if (items.some((item) => item.length === 0)) return block;

  const list = items.map((item, i) => `${nums[i]}. ${item}`).join("\n");
  return lead ? `${lead}\n\n${list}` : list;
}

/**
 * Agent 常把整篇回答压成一行：句号后面紧跟 "## 改了什么" 或 "**1. 立绘不动"。
 * markdown 只在行首认块级标记，被空格挤到句中的井号与星号一律当普通字符，
 * 面板里就显示成一串裸星号。
 *
 * 只补回车、不动一个字：句末标点 / 右括号之后的 "## 标题" 与 "**1. 编号" 各起一段。
 * 行内列表项（- / * / +）不碰 —— 那在正文里也可能只是个减号。
 */
const COMPRESSED_BLOCK =
  /([。；！？，、）),.;:!?"”』」])\s*(#{2,4}\s+|\*\*[1-9]\d?\.\s+)/g;

function breakBlocks(block: string): string {
  return block.replace(COMPRESSED_BLOCK, (_match, lead: string, mark: string) => lead + "\n\n" + mark);
}

/** 幂等：已经是列表的文本再跑一次不会变样（isStructured 会拦住）。 */
export function normalizeProse(text: string): string {
  if (!text) return text;
  return text
    .split(/(\n{2,})/)
    .map((part) =>
      /^\n+$/.test(part) ? part : isStructured(part) ? part : breakBlocks(splitNumbering(part)),
    )
    .join("");
}
