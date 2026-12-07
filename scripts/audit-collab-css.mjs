/**
 * 比对 globals.css 的 .pf-collab 段与 collab-design.css（设计稿原文）。
 *
 * 关键：按「媒体/条件上下文 + 选择器」建索引。只按选择器建 Map 会让
 * @media (min-width:1440px) 里的同名规则覆盖基础值，比对结果全错 —— 上一版
 * 就因此把 .split 的 55fr/45fr 判成冲突。
 *
 * 输出四类：
 *   patch  设计稿在任何上下文里都没有这个选择器 —— 实现独有，迁 patches
 *   add    选择器有，但这条声明在设计稿里缺失 —— 增量补丁，迁 patches
 *   clash  同名同上下文、同属性不同值 —— 真冲突，必须二选一并登记理由
 *   dup    选择器与声明都被设计稿完全覆盖 —— 冗余，删
 */
import { readFileSync } from "node:fs";
import postcss from "postcss";

const norm = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s+/g, " ").trim();
const splitSels = (s) => s.split(",").map(norm).filter(Boolean);
const ctxOf = (node) => {
  const out = [];
  for (let p = node.parent; p; p = p.parent) {
    if (p.type === "atrule") out.unshift(norm(p.params));
  }
  return out.join(" | ");
};

const FROM_LINE = Number(process.argv[2] ?? 1721);
const globals = postcss.parse(readFileSync("app/globals.css", "utf8"));
const design = postcss.parse(readFileSync("app/collab-design.css", "utf8"));

/** sel -> [{ctx, decls:Map}]，保留每个上下文里的写法定。 */
const index = new Map();
design.walkRules((r) => {
  if (r.parent?.type === "atrule" && /keyframes/.test(r.parent.name)) return;
  const ctx = ctxOf(r);
  const decls = new Map();
  r.walkDecls((d) => decls.set(d.prop, d.value));
  for (const s of splitSels(r.selector)) {
    const list = index.get(s) ?? [];
    list.push({ ctx, decls });
    index.set(s, list);
  }
});

const patch = [], add = [], clash = [], dup = [];
globals.walkRules((r) => {
  if ((r.source?.start?.line ?? 0) < FROM_LINE) return;
  if (r.parent?.type === "atrule" && /keyframes/.test(r.parent.name)) return;
  const sels = splitSels(r.selector);
  if (!sels.length) return;
  const ctx = ctxOf(r);
  const mine = new Map();
  r.walkDecls((d) => mine.set(d.prop, d.value));
  const missing = sels.filter((s) => !index.has(s));
  if (missing.length) { patch.push({ line: r.source.start.line, ctx, sels, missing }); return; }
  const added = [], conflicted = [];
  for (const s of sels) {
    const entries = index.get(s);
    const same = entries.find((e) => e.ctx === ctx) ?? null;
    for (const [p, v] of mine) {
      const pool = same ? [same] : entries;
      const hit = pool.find((e) => e.decls.has(p));
      if (!hit) added.push(s + " " + p);
      else if (hit.decls.get(p) !== v) conflicted.push(s + " " + p + ": " + v + "  (design: " + hit.decls.get(p) + ")");
    }
  }
  if (conflicted.length) clash.push({ line: r.source.start.line, ctx, sel: sels.join(", "), diffs: conflicted, added });
  else if (added.length) add.push({ line: r.source.start.line, ctx, sel: sels.join(", "), added });
  else dup.push({ line: r.source.start.line, ctx, sel: sels.join(", ") });
});

console.log("patch:", patch.length, "add:", add.length, "clash:", clash.length, "dup:", dup.length);
console.log("\n--- PATCH ---");
for (const p of patch) console.log(p.line + " | " + (p.ctx ? "[" + p.ctx + "] " : "") + p.missing.join(", "));
console.log("\n--- ADD（只缺声明）---");
for (const a of add) console.log(a.line + " | " + (a.ctx ? "[" + a.ctx + "] " : "") + a.sel + "  +" + a.added.length);
console.log("\n--- CLASH ---");
for (const c of clash) console.log(c.line + " | " + (c.ctx ? "[" + c.ctx + "] " : "") + c.sel + "\n    " + c.diffs.join("\n    "));
console.log("\n--- DUP ---");
for (const d of dup) console.log(d.line + " | " + (d.ctx ? "[" + d.ctx + "] " : "") + d.sel);
