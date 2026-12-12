/**
 * 正文的「语气分层」：渲染前把回复里固定出现的那几块，换成 markdown 能表达的形式，
 * 轻重交给 CSS 决定 —— 渲染层不猜语义，只认几个写死的首词与形态。
 *
 * 为什么需要：一条回复的结构是稳定的（结论 → 依据列表 → 下一步 → 自主决策），但
 * markdown 只有标题/列表/引用三种块，全挤成段落时读者得自己分拣。这里做三件事：
 *
 *   ① 路径与 sha 包成行内代码 —— `agent-host/rpc-manager.ts` 原本和正文同色同字号，
 *     扫读时和普通词没有区别（CSS 已把它做成 chip）。
 *   ② 「下一步 / 待你 / 自主决策」这类整段 → 引用块；语气由 blockquote 的首词决定，
 *     样式在 CSS 里：行动项抬亮，审计信息降成小字。
 *   ③ 独立成行、≤20 字、冒号收尾的短句 → 微标签（#### ）。它不是标题，是过渡句。
 *
 * 幂等：代码块、已有引用/标题/列表、已包过反引号的内容一律不碰，跑两遍结果相同。
 */
import { isStructured } from "./prose.ts";

const FENCE = /^\s*(```|~~~)/;

/** 只认带扩展名的相对/绝对路径；单独的目录名（lib/collab）不标 —— 那更像正文。 */
const PATH_REF =
  /(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.(?:tsx?|jsx?|mjs|cjs|css|scss|md|json|ya?ml|py|rs|go|sh|html|toml|sql)/g;

/** 括号里的 sha：`(d1c22ab)`。裸 sha 不认 —— 会和普通十六进制、变量名撞。 */
const SHA_IN_PARENS = /\(([0-9a-f]{7,40})\)/g;

/**
 * URL 的合法尾巴：遇到空白、尖括号、引号、反引号、星号、中文/全角标点就停。
 *
 * 为什么必须自己定界：GFM 的 literal autolink 只认空白和 `<>` 作终止符，
 * 于是 `**http://127.0.0.1:8000**。我已在…` 会把 `**` 和整句中文一起吞进 href，
 * 粗体的闭合标记被吃掉 —— 界面上就是一串裸星号 + 一条 href 里带中文的链接。
 * 中文回复里「地址是 **http://…**。」几乎必然出现，这条边界得由这里定。
 */
const URL_AT = /https?:\/\/[^\s<>"`*，。；：！？、（）「」『』【】“”‘’\[\]{}|]+/g;

/** 句末的 ASCII 标点不属于 URL（英文写法里常见：`see http://x.dev.`）。 */
const URL_TAIL = /[.,;:!?]+$/;

/**
 * 一行里的裸 URL 包成 `<url>`：GFM 的尖括号 autolink 由 `>` 明确收尾，
 * 既不会吞掉后面的 `**` 与中文，href 也不会带上标点。
 *
 * 跳过四类已有归属的片段：行内代码、已有的 `<...>`、markdown 链接的目标 `](...)`。
 * 跳过它们同时也是**幂等**的来源：包过一遍的 URL 第二遍落在 `<...>` 段里，不再动。
 */
function linkUrlLine(line: string): string {
  return line
    .split(/(`[^`]*`|<[^<>\n]*>|\]\([^)\n]*\))/)
    .map((segment, index) => {
      if (index % 2 === 1) return segment;
      return segment.replace(URL_AT, (match) => {
        const url = match.replace(URL_TAIL, "");
        return url === match ? "<" + match + ">" : "<" + url + ">" + match.slice(url.length);
      });
    })
    .join("");
}

/** 围栏代码块内整行不动：里面的 URL 是代码，不是要点的链接。 */
export function linkUrls(text: string): string {
  let inFence = false;
  return text
    .split("\n")
    .map((line) => {
      if (FENCE.test(line)) {
        inFence = !inFence;
        return line;
      }
      return inFence ? line : linkUrlLine(line);
    })
    .join("\n");
}

/** 一行里的路径 / sha 包成行内代码，跳过已经被反引号与 `<...>` 包住的片段。 */
function chipInline(line: string): string {
  return line
    /* `<...>` 也要跳过：URL 里的 `docs/readme.md` 被 chip 成反引号会把链接劈成两半。 */
    .split(/(`[^`]*`|<[^<>\n]*>)/)
    .map((segment, index) => {
      if (index % 2 === 1) return segment;
      return segment
        .replace(PATH_REF, (match) => "`" + match + "`")
        .replace(SHA_IN_PARENS, (_match, sha: string) => "(`" + sha + "`)");
    })
    .join("");
}

/** 围栏代码块内整行不动：里面的路径与括号是代码，不是引用。 */
export function chipRefs(text: string): string {
  let inFence = false;
  return text
    .split("\n")
    .map((line) => {
      if (FENCE.test(line)) {
        inFence = !inFence;
        return line;
      }
      return inFence ? line : chipInline(line);
    })
    .join("\n");
}

/** 整段变成语气块的首词。写作者与渲染层之间唯一的约定，不做语义猜测。 */
const ACTION_LEAD = /^(下一步|接下来|还需要你|需要你|待你|等你)/;
const META_LEAD = /^(自主决策|备注|附：)/;

/** 整段 → 引用块：CSS 按首词决定是「抬亮」还是「降成小字」。 */
function quoteGroups(text: string): string {
  return text
    .split(/\n{2,}/)
    .map((block) => {
      const body = block.trim();
      if (!body || isStructured(body)) return block;
      if (!ACTION_LEAD.test(body) && !META_LEAD.test(body)) return block;
      return body
        .split("\n")
        .map((line) => `> ${line}`)
        .join("\n");
    })
    .join("\n\n");
}

/** 微标签：独立成行的单行段、≤20 字、冒号收尾、不带句末标点。 */
const LABEL_MAX_CHARS = 20;

function labelLines(text: string): string {
  return text
    .split(/\n{2,}/)
    .map((block) => {
      const body = block.trim();
      if (!body || body.includes("\n") || isStructured(body)) return block;
      if (body.length > LABEL_MAX_CHARS) return block;
      if (!/[：:]$/.test(body) || /[。！？；]/.test(body)) return block;
      return "#### " + body.replace(/[：:]$/, "");
    })
    .join("\n\n");
}

export function emphasizeProse(text: string): string {
  if (!text) return text;
  /** URL 先行：先包成 `<url>`，后面的路径 chip 才知道这一段要整块跳过。 */
  return chipRefs(linkUrls(labelLines(quoteGroups(text))));
}
