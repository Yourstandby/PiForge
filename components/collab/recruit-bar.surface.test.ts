/**
 * 结构护栏：招募条上的阻塞说明（.rb-note）。
 *
 * 实测 bug：档位切到「关闭」后，说明文字是一串裸琥珀字，被 nowrap 挤到第二行，
 * 正好和板头那排「运行中 · 思考中 · 空闲」同一高度 —— 两句话挨着读，人只看到
 * 「招募…关闭…思考中」糊成一片，看着像渲染坏了。钉住四件事：
 *   1. 说明占满整行并且自带底板（不是接在按钮后面的半句话）；
 *   2. 「档位＝关闭」用中性灰，「被额度拦下」才用琥珀，「报错」才用红 —— 三态不同色；
 *   3. 文案先给结论再给做法，光写「招募已关闭」等于让人自己去猜怎么开；
 *   4. 底板的令牌必须在 v2 里真实存在（写不存在的令牌，颜色会悄悄退化成继承色）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const component = read("./RecruitBar.tsx");
const css = read("../../app/collab-v2.css");
const dict = read("../../lib/i18n/dictionaries.ts");

test("阻塞说明占满整行、有自己的底板，不再是一串裸字", () => {
  const rule = css.slice(css.indexOf(".recruit-bar > .rb-note {"), css.indexOf(".recruit-bar > .rb-note-text"));
  assert.match(rule, /flex: 1 0 100%/, "必须独占一行，否则又和板头那排状态挤在一起");
  assert.match(rule, /background:/, "裸字在浅底板上读不出层次");
  assert.match(rule, /border-left:/, "左缘是「这一段是说明」的形状信号");
  assert.ok(!/JetBrains Mono/.test(rule), "系统跟人说的话用 Inter，等宽只留给命令与数字");
});

test("三态不同色：关闭=中性，被拦=琥珀，报错=红", () => {
  assert.match(component, /data-tone=\{policy === "off" \? "off" : "blocked"\}/);
  assert.match(component, /data-tone="error"/);
  const off = css.slice(css.indexOf('.rb-note[data-tone="off"]'), css.indexOf('.rb-note[data-tone="error"]'));
  assert.match(off, /--sunken/, "「关掉档位」是正常状态，不该用琥珀吓人");
});

test("文案先结论后做法：只说「已关闭」等于没给出口", () => {
  assert.match(dict, /"collab\.recruit\.offHint": "档位是「关闭」：切回「先问」或「自动」才能加席位。"/);
  assert.match(dict, /"collab\.recruit\.offHint": "Recruiting is off — switch the policy back to Ask or Auto to add a seat\."/);
});

test("底板令牌在 v2 里真实存在", () => {
  const block = css.slice(css.indexOf(".recruit-bar > .rb-note {"));
  const declared = new Set([...css.matchAll(/^\s*(--[a-z0-9-]+):/gm)].map((m) => m[1]));
  for (const token of new Set([...block.matchAll(/var\((--[a-z0-9-]+)\)/g)].map((m) => m[1]))) {
    assert.ok(declared.has(token), "令牌 " + token + " 在 v2 里没定义");
  }
});
