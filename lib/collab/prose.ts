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
 * 编号列表写完后直接换行、句号收在列表**后面**的尾巴：`…
1. 甲
2. 乙。`
 *
 * 上面那条「编号前必须是分隔符」的规则里，`\n` 也算分隔符，但换行后面跟的
 * 若已经是 `1.` 这种行首列表，整块会被 `isStructured` 挡住 —— 这里补那种
 * 只有一个空行、没被挡住的形态（`引导句\n1. 甲\n2. 乙。`）。
 */
const LIST_LINE = /^\s*\d{1,2}[.)）]\s+/;

/**
 * 「结论句 + 有序列表」被拼成了同一段：`判据只有三行，够用：1. 甲  2. 乙`。
 *
 * 为什么需要：`1.` 这种带半角句点的编号在 `NUMBER_AT` 之外（那个只认 `1)` `1）`），
 * 而 `**1. 编号**` 的压行形态由 COMPRESSED_BLOCK 补回车 —— 于是同一段话，取决于
 * Agent 写的是 `1)` 还是 `1.`、`**1.` 还是裸 `1.`，会走出两条完全不同的渲染路径：
 * 一条还原成列表，一条原样交给 markdown。后者渲染出来就是一整段带行内编号的散文，
 * 读者看到的「序号被拆行」其实是浏览器在 `1.` 与正文之间任意换行。
 *
 * 这里把「冒号/句号收尾的引导句」与「紧跟着的行首序号行」切成两段，只切不添字：
 * 列表每项都以序号开头、后面至少有一个非空白字符才算数（`1.` 后面直接空的不要）。
 */
const LEAD_GLUED_LIST = /^([^\n]*?[：:。])\s*(?=\d{1,2}[.)、]\s+\S)/;

function splitLeadLine(block: string): string[] {
  const match = LEAD_GLUED_LIST.exec(block);
  if (!match) return [block];
  const lead = match[1]!.trim();
  const rest = block.slice(match[0].length);
  /* 引导句本身太长就不是「引导句」了（正文里一句以冒号收尾的长句很常见），不动。 */
  if (!lead || lead.length > LEAD_MAX_CHARS) return [block];
  return [lead, "\n\n" + rest];
}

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

/**
 * 把「引导句 + 紧贴着它的行首列表」拆成两块：返回的每一块都已经带上与上一块之间的空行。
 * 列表项一律原样保留（只切位置，不重排、不改标点）。
 */
function splitListLead(block: string): string {
  const [head, rest] = splitLeadLine(block);
  if (!rest) return head;
  return head + rest.split("\n").map((line) => (LIST_LINE.test(line) ? line.replace(/\s+$/u, "") : line)).join("\n");
}

/** 引导句长度上限：超过它就不该被当成列表的标题了。 */
const LEAD_MAX_CHARS = 30;

/**
 * 块里的空行与空白块。
 *
 * 空块交给 markdown 不报错，但它在流里会占一次块级间距（`\n\n\n\n` 在两个段落之间
 * 就是一道凭空多出来的空白）；解析器自己的中间产物（splitNumbering 返回的 `lead\n\n…`）
 * 再被外层的 `split(/\n{2,}/)` 拆一遍，很容量产出空片。这里统一收：
 * 去掉每行行尾空白、折叠连续空行、丢掉 trim 后为空的块。
 * 只改空白，不动正文里任何一个字。
 */
function tidyBlocks(text: string): string {
  return text
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/u, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** 幂等：已经是列表的文本再跑一次不会变样（isStructured 会拦住）。 */
export function normalizeProse(text: string): string {
  if (!text) return text;
  const out = text
    .split(/(\n{2,})/)
    .map((part) =>
      /^\n+$/.test(part)
        ? part
        : isStructured(part)
          ? part
          : splitListLead(breakBlocks(splitNumbering(part))),
    )
    .join("");
  return tidyBlocks(out);
}
