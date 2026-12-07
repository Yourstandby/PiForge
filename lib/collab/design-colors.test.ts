import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import postcss from "postcss";

/* 协作页的「颜色位」守卫。
 *
 * 设计稿把每种语义都写成了属性选择器带色：.note[data-tone="ok"]、.tool-res[data-ok="true"]、
 * .rcruit[data-decision="approved"]、.msg[data-target="true"]……样式写好了，但组件从不
 * 输出那个值，颜色就等于没有 —— 界面上永远只会是默认那一档，而且没人会注意到。
 * 这里把设计稿里所有「带色 + 带属性」的选择器拉出来，逐个到组件源码里找落点：
 * 字面量（data-k="ok"）或 JSX 表达式（data-decision={...}）都算接上了。
 */

const designCss = readFileSync("app/collab-design.css", "utf8");
const componentSrc = (() => {
  const dir = "components/collab";
  return readdirSync(dir)
    .filter((f) => f.endsWith(".tsx") || f.endsWith(".ts"))
    .map((f) => readFileSync(dir + "/" + f, "utf8"))
    .join("\n");
})();

/** 只收「这条规则自己会决定颜色」的：颜色/背景/边框声明。 */
const colorSelectors = (): Map<string, string[]> => {
  const out = new Map<string, string[]>();
  const root = postcss.parse(designCss);
  root.walkRules((rule) => {
    const hasColor = (rule.nodes ?? []).some(
      (node) => node.type === "decl" && /color|background|border/.test(node.prop),
    );
    if (!hasColor) return;
    for (const m of rule.selector.matchAll(/\[([a-z-]+)(?:="([^"]*)")?\]/g)) {
      const name = m[1]!;
      const value = m[2];
      const key = value === undefined ? name : name + '="' + value + '"';
      const list = out.get(key) ?? [];
      if (!list.includes(rule.selector)) list.push(rule.selector);
      out.set(key, list);
    }
  });
  return out;
};

test("设计稿里每个带色的属性选择器都能在组件里找到落点", () => {
  const missing: string[] = [];
  for (const key of colorSelectors().keys()) {
    const name = key.split("=")[0]!;
    const wired = componentSrc.includes("[" + key + "]") || componentSrc.includes(name + "=");
    if (!wired) missing.push(key);
  }
  assert.deepEqual(missing, [], "这些颜色位组件里没有输出对应属性：\n" + missing.join("\n"));
});

/** 具体值的枚举也要真的写出来，不能只靠一个变量兜着。 */
test("招募卡与消息高亮的颜色位写的是真值", () => {
  for (const literal of ['"approved"', '"rejected"', "data-decision={", "data-target={"]) {
    assert.ok(componentSrc.includes(literal), "组件里找不到 " + literal);
  }
});
