/**
 * 一次性迁移：把 globals.css 里那 381 行 .pf-collab 节选搬到 app/collab-patches.css。
 *
 * 背景：globals 段是设计稿样式的前一版快照（节选），与 app/collab-design.css
 * 双份定义。加载顺序能解决「同权重」，解决不了「权重不同」—— 旧快照里
 * .pf-collab .msg[data-group="cont"] .msg-head 会压过设计稿的同名低权重规则，
 * 于是改设计稿不生效，看起来「对不上设计稿」。
 *
 * 迁移规则（先跑 scripts/audit-collab-css.mjs 看分类）：
 *   dup    设计稿完全覆盖（含 token 等价值）      -> 删
 *   add    设计稿有选择器但缺这些声明            -> 只搬缺的声明
 *   clash  同属性不同值                           -> 搬我们的值，登记到 DEVIATION
 *   patch  设计稿完全没有这个选择器               -> 整条搬
 *
 * 搬进 collab-patches.css 的每条规则都把 .pf-collab 写成 .pf-collab.pf-collab：
 * 双类只为提一级权重，保证补丁稳定压过设计稿同选择器（不依赖加载顺序，也不
 * 依赖对方是不是恰好写在 @media 里）。配合 layout.tsx 里 patches 后加载。
 */
import { readFileSync, writeFileSync } from "node:fs";
import postcss from "postcss";

const FROM_LINE = 1721;
const OUT = "app/collab-patches.css";

const norm = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s+/g, " ").trim();
const splitSels = (s) => s.split(",").map(norm).filter(Boolean);
const ctxOf = (node) => {
  const out = [];
  for (let p = node.parent; p; p = p.parent) if (p.type === "atrule") out.unshift(norm(p.params));
  return out.join(" | ");
};

/** 设计稿的 token 化写法与写死值等价，视为已被覆盖。 */
const EQUIV = [
  ["var(--surface)", "#fff"], ["var(--canvas)", "#FBFBFD"],
  ["var(--accent-line)", "#DDE1FB"], ["var(--accent-soft)", "#EEF0FE"],
  ["var(--ink-sub)", "#8A93A2"], ["var(--ink-mono)", "#8A93A2"],
];
const sameValue = (a, b) => a === b || EQUIV.some(([x, y]) => (a === x && b === y) || (a === y && b === x));

const globals = postcss.parse(readFileSync("app/globals.css", "utf8"));
const design = postcss.parse(readFileSync("app/collab-design.css", "utf8"));

const index = new Map();
design.walkRules((r) => {
  if (r.parent?.type === "atrule" && /keyframes/.test(r.parent.name)) return;
  const ctx = ctxOf(r);
  const decls = new Map();
  r.walkDecls((d) => decls.set(d.prop, d.value));
  for (const s of splitSels(r.selector)) (index.get(s) ?? index.set(s, []).get(s)).push({ ctx, decls });
});

const hoist = (sel) => sel.split(",").map((raw) => {
  const s = raw.trim();
  return s.startsWith(".pf-collab") ? s.replace(".pf-collab", ".pf-collab.pf-collab") : s;
}).join(", ");

const blocks = [];   // {comment[], rules[]}
const deviations = [];
let dropped = 0;

globals.walkRules((r) => {
  if ((r.source?.start?.line ?? 0) < FROM_LINE) return;
  if (r.parent?.type === "atrule" && /keyframes/.test(r.parent.name)) return;
  const sels = splitSels(r.selector);
  if (!sels.length) return;
  const ctx = ctxOf(r);

  const keep = [];
  r.walkDecls((d) => {
    const entries = sels.flatMap((s) => index.get(s) ?? []);
    const hit = entries.find((e) => e.ctx === ctx) ?? null;
    const pool = hit ? [hit] : entries;
    const found = pool.find((e) => e.decls.has(d.prop));
    if (!found) { keep.push(d.clone()); return; }               // patch / add
    if (!sameValue(found.decls.get(d.prop), d.value)) {          // clash
      keep.push(d.clone());
      deviations.push(sels[0] + " { " + d.prop + ": " + d.value + " }  // 设计稿: " + found.decls.get(d.prop));
    }
  });

  if (!keep.length) { dropped++; return; }

  // 注释：只带出紧挨着的连续注释，作为这一块的说明。
  const comments = [];
  for (let n = r.prev(); n && n.type === "comment"; n = n.prev()) comments.unshift(n.text);

  blocks.push({
    comments,
    ctx,
    sel: hoist(r.selector),
    decls: keep.map((d) => d.prop + ": " + d.value + ";").join(" "),
  });
});

const head = `/* 协作工作台：实现侧对设计稿的**唯一**补丁层。
 *
 * 来源与边界：
 *   - 视觉/排版的事实标准是 app/collab-design.css（由 scripts/port-design-css.mjs
 *     从 PiForge_UI/App.jsx 原样搬出，不要手改）。本文件只放设计稿没写、或者
 *     设计稿写了但实现必须偏离的样式。
 *   - 由 scripts/migrate-collab-patches.mjs 一次性从 app/globals.css 迁出
 *     （那是设计稿的旧快照，双份定义导致「改了设计稿不生效」）。之后手改这里。
 *   - 每条规则把 .pf-collab 写成 .pf-collab.pf-collab：双类提一级权重，稳定压过
 *     设计稿里的同选择器（设计稿有 .note .msg-text 这种 3 类选择器，单类补丁压不住）。
 *   - 新增补丁必须同步登记到下方 DEVIATIONS 表，scripts/audit-collab-css.mjs
 *     会在测试里校验「补丁里的每条规则都有登记」。
 *
 * DEVIATIONS（偏离设计稿的清单，改之前先读理由）
`;

const tail = ` */
`;

// 按媒体上下文分组输出：@media 里的补丁必须留在同一个 @media 里，
// 否则「宽屏右栏封顶」会变成所有宽度都生效。
const groups = [];
for (const b of blocks) {
  const g = groups.find((x) => x.ctx === b.ctx) ?? (groups.push({ ctx: b.ctx, items: [] }), groups[groups.length - 1]);
  g.items.push(b);
}
const render = (b) => (b.comments.length ? "/* " + b.comments.join("\n   ") + " */\n" : "") + b.sel + " { " + b.decls + " }";
const body = groups.map((g) => {
  const inner = g.items.map(render).join("\n");
  if (!g.ctx) return inner;
  return "@media " + g.ctx + " {\n" + inner.split("\n").map((l) => "  " + l).join("\n") + "\n}";
}).join("\n\n");

const devTable = deviations.length
  ? deviations.map((d) => " *   - " + d).join("\n")
  : " *   - （无）";

writeFileSync(OUT, head + devTable + "\n" + tail + "\n" + body + "\n");
console.log(OUT + " 规则 " + blocks.length + " 丢弃 " + dropped + " 偏离登记 " + deviations.length);
