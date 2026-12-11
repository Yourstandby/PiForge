/**
 * 结构护栏：工作区健康哨（顶栏药丸 + 说明卡）。
 *
 * 钉的是这一轮改位置的纪律，不是像素：
 *   1. 只在顶栏出现一次，不再有压在顶栏下方的整块横幅；
 *   2. 红色留给真错误 —— 只读是常态，用琥珀；只是缺源用灰；
 *   3. 说明卡必须说清「被挡住的是哪两个动作」，否则人只会觉得按钮坏了；
 *   4. 样式只用真实存在的令牌（写过 --line 那种不存在的，CSS 不报错、
 *      颜色悄悄退化成继承色，整块辅助信息会变成正文强度）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const component = read("./ReadOnlyBanner.tsx");
const surface = read("./CollabSurface.tsx");
const css = read("../../app/collab-v2.css");

test("健康哨只在顶栏渲染一次：不再有压顶的整块横幅", () => {
  const uses = surface.match(/<ReadOnlyBanner\b/g) ?? [];
  assert.equal(uses.length, 1, "多挂一处就是两份状态，改一处忘一处");
  /* 必须在 <header className="top"> 内部：挪到外面就又变成一条压在流上面的横条。 */
  const headerAt = surface.indexOf('className="top"');
  const useAt = surface.indexOf("<ReadOnlyBanner");
  const splitAt = surface.indexOf('className="split"');
  assert.ok(headerAt > 0 && useAt > headerAt && useAt < splitAt, "药丸属于顶栏，不能回到两栏之上");
});

test("颜色跟严重度走：只读=琥珀，缺源=灰，红色不下场", () => {
  assert.match(component, /health\.readOnly \? "warn" : "muted"/);
  const pill = css.slice(css.indexOf(".health-pill[data-tone=\"warn\"]"), css.indexOf(".health-pill-caret"));
  assert.ok(pill.length > 0, "琥珀态必须有独立样式");
  assert.ok(!/#dc2626|--st-block/.test(pill), "红色是留给真错误的，只读不该用");
});

test("说明卡说清挡住了什么：只写「只读」等于没说", () => {
  assert.match(component, /派活 \/ 合并/, "要点名被挡的两个动作");
  assert.match(component, /读代码、跑命令/, "同时要说清此刻仍能做什么");
});

test("人话住在真源表里，路径只放 title", () => {
  const sources = read("../../lib/collab/health-sources.ts");
  assert.match(sources, /没有 loop 计划/, "文案归 health-sources，不归组件");
  assert.ok(!/没有 loop 计划/.test(component), "组件里再写一份文案，两处迟早说不同的话");
  assert.match(component, /title=\{path\}/, "完整路径降级到 tooltip");
});

test("只有真异常才亮药丸：没启用的能力不该占顶栏", () => {
  assert.match(component, /if \(!health\.readOnly && issues\.length === 0\) return null/);
  assert.ok(!/health\.idle/.test(component), "idle 只进能力面板，药丸的可见性不该看它");
});

test("浮层关掉要把焦点还给药丸", () => {
  assert.match(component, /pillRef\.current\?\.focus\(\)/);
});

test("浮层能收：点外面与 Esc 都要关", () => {
  assert.match(component, /mousedown/);
  assert.match(component, /Escape/);
});

test("样式只用真实存在的令牌", () => {
  const block = css.slice(css.indexOf("/* ============================ 7. 工作区健康哨"));
  const used = new Set([...block.matchAll(/var\((--[a-z0-9-]+)\)/g)].map((m) => m[1]));
  /* 令牌不全住在 v2 里：--sunken-2 / --paper-2 是 patches 那层定义的（它也参与同一次渲染）。
     只扫一份会把它当成"没定义"，这条测试于是长期红着 —— 红着的护栏等于没有护栏。 */
  const patches = read("../../app/collab-patches.css");
  /* 不能锚行首：patches 那一层把十几个令牌写在同一条规则里（空格分隔，不是每行一个）。 */
  const declared = new Set(
    [...(css + patches).matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1]),
  );
  for (const token of used) {
    assert.ok(declared.has(token), "令牌 " + token + " 在 v2 里没定义，颜色会悄悄退化");
  }
});
