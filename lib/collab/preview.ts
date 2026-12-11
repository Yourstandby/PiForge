/**
 * 折叠预览的截断规则。
 *
 * 单独放在 lib 里是因为它是纯函数、值得被测试：这类「显示半行 Markdown」的
 * 毛病只有在具体文本上才复现得出来，靠人眼在 UI 里看是碰运气。
 */

/** 默认上限（字符）。 */
export const PREVIEW_CHARS = 420;

/** 行内标记被截断时收个尾（`**`、反引号没闭合会让后文整段变形）。 */
function tidyInline(text: string): string {
  let out = text;
  for (const token of ["**", "`"]) {
    if ((out.split(token).length - 1) % 2 === 1) out = out.slice(0, out.lastIndexOf(token));
  }
  return out;
}

/**
 * 切点不能落在一个 UTF-16 字符的中间。
 *
 * `slice(0, n)` 是按码元切的：n 恰好落在 emoji / 生僻字的代理对中间时，尾位上就是一个
 * 孤立的高位代理（`\ud83d`），浏览器拿它渲染不出来 —— 界面上表现为预览末尾凭空多出
 * 一截空白。这与“行高 / 外边距”长得一模一样，但原因不在 CSS。
 * 这里退一个码元（只在确实是高位代理且后面紧跟着低位代理时），保证按字符切。
 */
function safeCut(text: string, at: number): string {
  if (at <= 0 || at >= text.length) return at <= 0 ? "" : text;
  const last = text.charCodeAt(at - 1);
  const next = text.charCodeAt(at);
  const isHighSurrogate = last >= 0xd800 && last <= 0xdbff;
  const isLowSurrogate = next >= 0xdc00 && next <= 0xdfff;
  return text.slice(0, isHighSurrogate && isLowSurrogate ? at - 1 : at);
}

/**
 * 引导句后面直接贴着行首序号（`判据只有三行，够用：1. 甲`）：先把它拆成两段。
 *
 * 不拆的话整块只有“一段”，上面那些“按段落切”的保护全部失效，退回 clipAtSentence：
 * 退到最后一个句末标点就把列表全丢掉，退不到就硬切在句子中间 —— 预览末尾于是
 * 半句话 + 一截列表混在一起。拆开之后切点自然落在句号后。
 */
const PREVIEW_LEAD = /^([^\n]*?[：:。])\s*(?=\d{1,2}[.)、]\s+\S)/;

function splitLead(block: string): string {
  const match = PREVIEW_LEAD.exec(block);
  if (!match) return block;
  return match[1]!.trim() + "\n\n" + block.slice(match[0].length);
}

/**
 * 一整段没有换行可切（中文长段落就是这样）：退到句末标点，别切在句子中间。
 * 找不到句末就退回字符上限 —— 那时也只能硬切。
 */
function clipAtSentence(text: string, budget: number): string {
  const slice = safeCut(text, budget);
  const cut = Math.max(
    slice.lastIndexOf("。"),
    slice.lastIndexOf("！"),
    slice.lastIndexOf("？"),
    slice.lastIndexOf("；"),
    slice.lastIndexOf(". "),
    slice.lastIndexOf("\n"),
  );
  return safeCutWithEnd(tidyInline(cut > budget * 0.4 ? slice.slice(0, cut + 1) : slice));
}

/** 尾巴上只剩半个代理对（成对标记被剪掉之后才会出现）：连那个孤立码元一起去掉。 */
function safeCutWithEnd(text: string): string {
  const last = text.charCodeAt(text.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? text.slice(0, -1) : text;
}

/** 从这一块里按行挤出不超过 budget 的内容；一行都放不下时返回 null。 */
function headLines(block: string, budget: number): string | null {
  if (budget <= 0) return null;
  const lines = block.split("\n");
  const head: string[] = [];
  let chars = 0;
  for (const line of lines) {
    if (head.length > 0 && chars + line.length + 1 > budget) break;
    head.push(line);
    chars += line.length + 1;
  }
  return head.length > 0 && head.length < lines.length ? head.join("\n") : null;
}

/**
 * 按空行分段，逐段累计到阈值就停。
 *
 * 不采用「按字符截断再回退到最近的边界」：回退失败时会吐出半行 Markdown ——
 * 标题行被切成 `#4`、列表项断在符号后面，渲染出来是一行莫名其妙的残片。
 * 按整段切，切点永远落在段落之间，语法天然完整。
 */
export function previewOf(text: string, limit: number = PREVIEW_CHARS): string {
  const blocks = text.split(/\n{2,}/).flatMap((block) => splitLead(block).split(/\n{2,}/));
  const kept: string[] = [];
  let used = 0;

  for (const block of blocks) {
    /* 第一块就超过上限：按行挤，一行都挤不下才退化成字符截断（至少不显示空白）。 */
    if (kept.length === 0 && block.length > limit) {
      kept.push(headLines(block, limit) ?? clipAtSentence(block, limit));
      break;
    }
    const cost = block.length + 2;
    if (kept.length > 0 && used + cost > limit) {
      /* 前面攒得太少（只剩一个标题、一两行）就把这块按行挤进来：预览空着比
         截断更糟。攒够一半以上才干脆停下。 */
      if (used < limit * 0.5) {
        const head = headLines(block, limit - used) ?? clipAtSentence(block, limit - used);
        if (head) kept.push(head);
      }
      break;
    }
    kept.push(block);
    used += cost;
  }

  /* 以标题行收尾没有意义：标题是给下面内容做索引的，缺了内容就只剩一个孤零零
     的 `## 4`（残片问题的另一种形态）。至少留一块，别把预览清空。 */
  while (kept.length > 1 && /^#{1,6}\s/.test(kept[kept.length - 1])) kept.pop();

  const preview = kept.join("\n\n");
  /* 代码围栏被切在中间：补一个收尾，否则预览里后面全是代码样式。 */
  const fences = (preview.match(/^```/gm) ?? []).length;
  return fences % 2 === 1 ? preview + "\n```" : preview;
}

/**
 * 结论豁免：折叠预览永远先保住结论句。
 *
 * 为什么会缺结论：回答按「结论在前」写，但预览按段落顺序攒 420 字，前面一段
 * 派活清单/背景就把预算吃光，结论留在折叠线以下 —— 人看到的是「怎么没结论」。
 *
 * 判据刻意窄：只认段首自报「结论」或「一句话」的块。不猜正文里的因此/所以：
 * 猜错了就变成预览说了一句正文没说过的话。
 */
const CONCLUSION_HEAD = /^(?:\*\*)?(?:结论|一句话)(?:\*\*)?\s*[：:]/;

/** 这一块是不是自报的结论段。 */
export function conclusionBlockOf(block: string): string | null {
  const head = (block.trimStart().split("\n")[0] ?? "").trim();
  return CONCLUSION_HEAD.test(head) ? block.trim() : null;
}

/** 从全文里找第一块自报结论的段落（找不到返回 null）。 */
export function conclusionOf(text: string): string | null {
  for (const block of text.split(/\n{2,}/)) {
    const hit = conclusionBlockOf(block);
    if (hit) return hit;
  }
  return null;
}

/**
 * 带结论豁免的预览：结论段排第一，其余按原规则攒预算。
 * 顺序只换不改：切点规则与围栏收尾全部沿用 previewOf。
 */
export function previewWithConclusion(text: string, limit: number = PREVIEW_CHARS): string {
  const conclusion = conclusionOf(text);
  if (!conclusion) return previewOf(text, limit);
  const room = limit - Math.min(conclusion.length + 2, limit);
  const rest = text.replace(conclusion, "").trim();
  if (!rest) return conclusion;
  const tail = room > 0 ? previewOf(rest, room) : "";
  return tail ? conclusion + "\n\n" + tail : conclusion;
}
