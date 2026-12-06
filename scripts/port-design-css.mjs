/**
 * 把设计稿 PiForge_UI/App.jsx 里的 CSS 常量整块搬到 app/collab-design.css。
 *
 * 为什么要有脚本而不是拷一遍文件：设计稿还在改，手抄一次就跟不上了。重跑即对齐。
 * 三条转换规则：
 *   1. 选择器统一加 `.pf-collab ` 前缀。我们的 DOM 是 .pf-collab 外包一层 .app，
 *      而设计稿里 .app 就是根 —— 所以 .app 只加前缀，不改名（改成根会把设计稿的
 *      grid 套在只有一个孩子的外层上）。
 *   2. html / body / *#root / ::selection 这类全局 reset 丢弃：作用域内不需要，
 *      留着会污染管理台。
 *   3. @media / @keyframes 原样保留，只给里面的选择器加前缀。
 *
 * 注意：输出文件不要手改。改了这里没改设计稿，下次重跑就丢。
 */
import { readFileSync, writeFileSync } from "node:fs";

const SOURCE = "PiForge_UI/App.jsx";
const TARGET = "app/collab-design.css";

/** 从 App.jsx 里抠出 `const CSS = \`...\`` 的模板串。 */
function extractCss(src) {
  const marker = "const CSS = `";
  const start = src.indexOf(marker);
  if (start < 0) throw new Error(SOURCE + " 里找不到 const CSS");
  let i = start + marker.length;
  let out = "";
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\\") { out += ch + src[i + 1]; i += 2; continue; }
    if (ch === "`") break;
    out += ch;
    i++;
  }
  return out;
}

/** 选择器列表加前缀；返回空串表示整条丢弃。 */
function prefixSelectorList(list) {
  const out = [];
  for (const raw of list.split(",")) {
    const part = raw.trim();
    if (!part) continue;
    if (/^(html|body|\*|#root|-webkit-|::selection|@)/.test(part)) continue;
    if (part === ":root") { out.push(".pf-collab"); continue; }
    if (part.startsWith(".pf-collab")) { out.push(part); continue; }
    out.push(".pf-collab " + part);
  }
  return out.join(", ");
}

/** 逐条搬：按配对括号切开，@media 递归进去，其余原样加前缀。 */
function port(text, indent = "") {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const brace = text.indexOf("{", i);
    if (brace < 0) break;
    const sel = text.slice(i, brace).trim();
    let depth = 1;
    let j = brace + 1;
    while (j < text.length && depth > 0) {
      if (text[j] === "{") depth++;
      else if (text[j] === "}") depth--;
      j++;
    }
    const body = text.slice(brace + 1, j - 1);
    if (sel.startsWith("@media")) {
      out += indent + sel + " {\n" + port(body, indent + "  ") + indent + "}\n";
    } else if (sel.startsWith("@")) {
      out += indent + sel + " {" + body + "}\n";
    } else if (sel) {
      const prefixed = prefixSelectorList(sel);
      if (prefixed) out += indent + prefixed + " {" + body + "}\n";
    }
    i = j;
  }
  return out;
}

const header = `/* 由 ${SOURCE} 的 CSS 常量整块搬来。重跑：node scripts/port-design-css.mjs
   规则见脚本头注释；不要手改本文件。 */\n`;
const css = extractCss(readFileSync(SOURCE, "utf8")).replace(/\/\*[\s\S]*?\*\//g, "");
const out = header + port(css);
writeFileSync(TARGET, out.replace(/\n{3,}/g, "\n\n"));
console.log(
  TARGET,
  "规则", (out.match(/\{/g) || []).length,
  "media", (out.match(/@media/g) || []).length,
  "行", out.split("\n").length,
);
