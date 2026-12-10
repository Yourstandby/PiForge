/**
 * 退役补丁层的「视觉」规则：v2 层已经用同选择器同属性接管的部分，从 patches 里删掉。
 *
 * 为什么不能一次删完（这条是判据，不是借口）：
 *   patches 里除了视觉还承载布局与功能（grid-template-areas、@keyframes 引用、data-* 分支），
 *   这些在 v2 里没有对应声明 —— 删掉只会回落到设计稿基线，等于悄悄改版。
 *   所以本脚本只删「v2 有同选择器 + 同属性」的声明，验收标准是视觉回归像素零差异。
 *
 * 带 @media / @container / @supports 上下文的规则这轮一律不动：上下文内的覆盖关系
 * 还要单独核对一遍，混进来会让「零差异」这个验收失效。
 *
 * 用法：
 *   node scripts/retire-collab-patches.mjs          # 只报清单
 *   node scripts/retire-collab-patches.mjs --write  # 真删
 *
 * 每轮 v2 扩展之后跑一次；清单为空说明 patches 已经退到一个稳定的布局层。
 */
import postcss from "postcss";
import { readFileSync, writeFileSync } from "node:fs";

const WRITE = process.argv.includes("--write");
const norm = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s+/g, " ").trim();
const sels = (s) => s.split(",").map(norm).filter(Boolean);
const ctxOf = (n) => {
  const out = [];
  for (let p = n.parent; p; p = p.parent) if (p.type === "atrule") out.unshift(norm(p.params));
  return out.join(" | ");
};

const v2 = postcss.parse(readFileSync("app/collab-v2.css", "utf8"));
const patch = postcss.parse(readFileSync("app/collab-patches.css", "utf8"));

/** 选择器 → 它被 v2 定义过的属性集合（只收顶层、无 @media 上下文的规则）。 */
const owned = new Map();
v2.walkRules((r) => {
  if (r.parent?.type === "atrule") return;
  for (const s of sels(r.selector)) {
    const m = owned.get(s) ?? new Set();
    r.walkDecls((d) => m.add(d.prop));
    owned.set(s, m);
  }
});

const report = [];
let droppedDecls = 0;
let droppedRules = 0;
const trash = new Set();
patch.walkRules((r) => {
  if (r.parent?.type === "atrule" && /keyframes/.test(r.parent.name)) return;
  if (ctxOf(r)) return;
  const mine = sels(r.selector);
  if (!mine.some((s) => owned.has(s))) return;
  let total = 0;
  const doomed = [];
  r.walkDecls((d) => {
    total += 1;
    if (mine.some((s) => owned.get(s)?.has(d.prop))) doomed.push(d);
  });
  if (!doomed.length) return;
  report.push(
    "L" + r.source.start.line + " " + norm(r.selector).slice(0, 80) +
      "\n    − " + doomed.map((d) => d.prop + ": " + d.value.slice(0, 40)).join("\n    − "),
  );
  droppedDecls += doomed.length;
  if (doomed.length === total) { trash.add(r); droppedRules += 1; } else doomed.forEach((d) => d.remove());
});
for (const r of trash) r.remove();

console.log("可退役：" + droppedRules + " 条整规则 + " + (droppedDecls - (droppedRules ? 0 : 0)) + " 处声明（共 " + droppedDecls + " 处声明）");
console.log(report.slice(0, 24).join("\n"));
if (report.length > 24) console.log("…还有 " + (report.length - 24) + " 条");
if (!WRITE) console.log("\n（未写盘，加 --write 生效）");
else {
  writeFileSync("app/collab-patches.css", patch.toString());
  console.log("\n已写回 app/collab-patches.css");
}
