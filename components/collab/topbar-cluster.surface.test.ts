/**
 * 结构护栏：协作页顶栏的「右簇对齐」。
 *
 * 实测 bug（2026-12-10 截图）：顶栏里「0/1」和「能力」右缘还不到栏宽一半，
 * 中间空出约 300px；而「协作工作台」与头像堆叠被挤到最右，还出了横向溢出。
 * 根因：把簇推到栏尾的 margin-left:auto 挂在 .run-count 上，而 .run-count 在 DOM 里
 * 排在「能力」按钮**之前** —— 同一排里出现两个可拉伸断点，空白被劈成两半。
 * 钉住三件事：
 *   1. 整簇的 auto 只允许出现在簇首（.demo-badge）；
 *   2. .run-count 自己不许再带 auto；
 *   3. 顶栏不许出现横向滚动（overflow-x 必须是 hidden/auto 之外的显式约束之一）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const surface = read("./CollabSurface.tsx");
const patches = read("../../app/collab-patches.css");
const v2 = read("../../app/collab-v2.css");

/** 取某个选择器在 css 里所有声明块（去掉注释，只看真正的声明）。 */
function blocks(css: string, selector: string) {
  const out: string[] = [];
  for (let i = css.indexOf(selector + " {"); i >= 0; i = css.indexOf(selector + " {", i + 1)) {
    const end = css.indexOf("\n}", i);
    out.push(css.slice(i, end < 0 ? undefined : end));
  }
  return out;
}

test("顶栏右簇的 auto 只在簇首，.run-count 不再自带", () => {
  for (const block of blocks(patches, ".pf-collab.pf-collab .run-count")) {
    assert.ok(!/margin-left:\s*auto/.test(block), ".run-count 带 auto 会把空白劈成两半（它在「能力」按钮之前）");
  }
  const badge = blocks(v2, ".pf-collab.pf-collab .demo-badge");
  assert.ok(badge.length > 0, "找不到 .demo-badge 规则");
  assert.ok(badge.some((block) => /margin-left:\s*auto/.test(block)), "整簇的 auto 必须挂在 .demo-badge 上");
});

test("DOM 顺序与 auto 一致：run-count 之后才是 demo-badge 与头像堆叠", () => {
  const header = surface.slice(surface.indexOf("<header className=\"top\""));
  const bar = header.slice(0, header.indexOf("</header>"));
  const at = (cls: string) => bar.indexOf(cls);
  assert.ok(at("className=\"run-count\"") > 0, "顶栏里找不到 .run-count");
  assert.ok(at("className=\"demo-badge\"") > at("className=\"run-count\""), "demo-badge 必须排在 run-count 之后");
  assert.ok(at("className=\"stack\"") > at("className=\"demo-badge\""), "头像堆叠排在最后");
});

test("顶栏不许横向溢出", () => {
  const top = blocks(v2, ".pf-collab.pf-collab .top").join("\n") + blocks(read("../../app/collab-design.css"), ".pf-collab .top").join("\n");
  assert.ok(!/overflow-x:\s*(?!hidden|clip)/.test(top), "顶栏出现可滚动横向溢出＝右簇被裁掉");
});
