/**
 * 把设计稿 PiForge_UI/App.jsx 里的 CSS 常量整块搬到 app/collab-design.css。
 *
 * 为什么要有脚本而不是拷一遍文件：设计稿还在改，手抄就跟不上。重跑即对齐。
 *
 * 转换规则（全部走 postcss AST，不做字符串反推 —— 上一版手工扫括号时把
 * @keyframes 的帧选择器也加了前缀，写成 `.pf-collab 0%`，浏览器丢弃整组动画，
 * 立绘不动、正文竖排都是那一次留下的）：壹
 *   1. Rule 加 `.pf-collab ` 前缀。我们的 DOM 是 div.pf-collab 外包一层 .app，
 *      设计稿里 .app 就是根 —— 所以 .app 只加前缀不改名。
 *   2. @keyframes / @-webkit-keyframes 里的帧选择器（from / to / 0% / 100%）
 *      一律不动：靠 rule.parent 判断，结构上不可能被误伤。
 *   3. html / body / * / #root / ::selection / -webkit-* 这类全局 reset 丢弃。
 *   4. `:root` 改成 `.pf-collab`（令牌挂在本体上，抽屉那棵树也吃得到）。
 *   5. @media / @supports / @font-face 原样，只递归进 media 里的 Rule。
 *
 * 写盘前自检，任何一条不过就 throw，不落盘：
 *   括号平衡 / 无 `..` 前缀 / 无孤立 `.` 行 / @keyframes 数量与源一致 /
 *   每条 Rule 的选择器都以 .pf-collab 开头。
 *
 * 注意：输出文件不要手改。手改会在下次重跑时丢掉，需要偏离设计稿的样式请写
 * app/collab-patches.css（见 scripts/migrate-collab-patches.mjs 的说明）。
 */
import { readFileSync, writeFileSync } from "node:fs";
import postcss from "postcss";

const SOURCE = "PiForge_UI/App.jsx";
const TARGET = "app/collab-design.css";

/** 从 App.jsx 里抠出 `const CSS = \`...\`` 的模板串。 */
function extractCss(src) {
  const marker = "const CSS = \`";
  const start = src.indexOf(marker);
  if (start < 0) throw new Error(SOURCE + " 里找不到 const CSS");
  let i = start + marker.length;
  let out = "";
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\\") { out += ch + src[i + 1]; i += 2; continue; }
    if (ch === "\`") break;
    out += ch;
    i++;
  }
  return out;
}

const GLOBAL_SEL = /^(html|body|\*|#root|-webkit-|::selection)/;

/** 一条选择器加作用域；返回空串表示整条丢弃。 */
function prefixSelectorList(list) {
  const out = [];
  for (const raw of list.split(",")) {
    const part = raw.trim();
    if (!part) continue;
    if (GLOBAL_SEL.test(part)) continue;
    if (part === ":root") { out.push(".pf-collab"); continue; }
    if (part.startsWith(".pf-collab")) { out.push(part); continue; }
    out.push(".pf-collab " + part);
  }
  return out.join(", ");
}

const inKeyframes = (rule) => {
  for (let p = rule.parent; p; p = p.parent) {
    if (p.type === "atrule" && /keyframes$/i.test(p.name)) return true;
  }
  return false;
};

const css = extractCss(readFileSync(SOURCE, "utf8"));
const root = postcss.parse(css);

const sourceKeyframes = [];
root.walkAtRules((at) => { if (/keyframes$/i.test(at.name)) sourceKeyframes.push(at.name + at.params); });

root.walkRules((rule) => {
  if (inKeyframes(rule)) return;
  const next = prefixSelectorList(rule.selector);
  if (!next) rule.remove();
  else rule.selector = next;
});
root.walkAtRules((at) => {
  // 全局 reset 常包在 @media 里；空的 at-rule 顺手清掉。
  if (at.nodes && at.nodes.length === 0) at.remove();
});

const body = root.toString().trimEnd();
const header = `/* 由 ${SOURCE} 的 CSS 常量整块搬来。重跑：node scripts/port-design-css.mjs
 *
 * 不要手改本文件 —— 下次重跑就丢。需要偏离设计稿的样式写到
 * app/collab-patches.css 并在这条链路上后加载。
 *
 * 规则见脚本头注释；迁移时的三条硬约束：
 *   1. 只给 Rule 加 .pf-collab 前缀，@keyframes 帧选择器永不触碰；
 *   2. html / body / * / #root / ::selection 丢弃，:root 改挂 .pf-collab；
 *   3. 写盘前自检（括号 / 双点 / 孤立点 / keyframes 数量 / 前缀），不过就 throw。
 */
`;

const out = header + body + "\n";

// ---- 写盘前自检 ----
const check = (ok, msg) => { if (!ok) throw new Error("[port-design-css] " + msg); };
const braces = (t) => (t.match(/{/g) ?? []).length - (t.match(/}/g) ?? []).length;
check(braces(out) === 0, "括号不平衡：" + braces(out));
check(!out.includes("..pf-collab"), "出现 `..pf-collab` 双点选择器");
check(!/^\s*\.\s*$/m.test(out), "出现孤立的 `.` 行");
const reparsed = postcss.parse(out);
const outKeyframes = [];
reparsed.walkAtRules((at) => { if (/keyframes$/i.test(at.name)) outKeyframes.push(at.name + at.params); });
check(outKeyframes.length === sourceKeyframes.length,
  "keyframes 数量 " + outKeyframes.length + " != 源 " + sourceKeyframes.length);
check(outKeyframes.join("|") === sourceKeyframes.join("|"), "keyframes 名字集合与源不一致");
const bad = [];
reparsed.walkRules((rule) => {
  if (inKeyframes(rule)) return;
  for (const s of rule.selector.split(",")) {
    if (!s.trim().startsWith(".pf-collab")) bad.push(s.trim());
  }
});
check(bad.length === 0, "有 " + bad.length + " 条选择器没带前缀：" + bad.slice(0, 3).join(" | "));

writeFileSync(TARGET, out);
const rules = (out.match(/\{/g) ?? []).length;
console.log(TARGET + " 规则 " + rules + " keyframes " + outKeyframes.length + " 行 " + out.split("\n").length);
