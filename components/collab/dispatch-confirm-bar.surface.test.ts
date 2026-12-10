/**
 * 结构护栏：输入框上方那行「派活策略 + 任务书审计」的三态与控件语言。
 *
 * 为什么钉住：
 *   1. 这一行曾经是两个**原生 select** + 一句把 select 值复述一遍的灰字，长得像
 *      把设置表单塞进聊天框；退回去只要有人手滑加一个 \`<select\`，视觉立刻分叉。
 *   2. 三态（未声明 / 半声明 / 已声明）各对应一种视觉与出参：未声明挂「默认」徽标、
 *      半声明显示「未成对」且**两个都不发**、已声明去掉徽标。这三条是纯逻辑，
 *      抽在 lib/collab/dispatch-policy.ts，能直接断言，不用靠 grep 源码。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { EMPTY_POLICY, policyChip, policyPayload } from "../../lib/collab/dispatch-policy.ts";

const read = (rel: string) => readFileSync(join(process.cwd(), rel), "utf8");
const bar = read("components/collab/DispatchConfirmBar.tsx");
const css = read("app/collab-patches.css");

test("未声明：显示默认值并挂「默认」徽标", () => {
  const chip = policyChip(EMPTY_POLICY);
  assert.equal(chip.text, "canonical / human");
  assert.equal(chip.badge, "默认");
  assert.equal(chip.half, false);
});

test("已声明：显示真实值，不挂徽标", () => {
  const chip = policyChip({ mode: "local-only", mergeAuthority: "human" });
  assert.equal(chip.text, "local-only / human");
  assert.equal(chip.badge, null);
  assert.equal(chip.half, false);
});

test("半声明：显示「未成对」，且两个都不发", () => {
  const chip = policyChip({ mode: "canonical", mergeAuthority: "" });
  assert.equal(chip.half, true);
  assert.equal(chip.text, "未成对");
  assert.equal(chip.badge, null);

  assert.deepEqual(policyPayload({ mode: "canonical", mergeAuthority: "" }), {});
  assert.deepEqual(policyPayload({ mode: "", mergeAuthority: "human" }), {});
  assert.deepEqual(policyPayload(EMPTY_POLICY), {});
  assert.deepEqual(policyPayload({ mode: "direct-pr", mergeAuthority: "agent" }), {
    deliveryMode: "direct-pr",
    mergeAuthority: "agent",
  });
});

test("不再用原生 select：控件语言统一到 .seg + aria-pressed", () => {
  assert.ok(!bar.includes("<select"), "策略控件不许退回原生 select");
  assert.ok(bar.includes('className="seg"'), "两组策略都用既有的 .seg 结构");
  assert.ok(bar.includes("aria-pressed"), "seg 按钮要能被读屏读成开关");
  assert.ok(bar.includes('role="group"'), "两组要各自成组，读屏才知道在选什么");
  assert.ok(bar.includes("aria-expanded"), "折叠/展开必须报出状态");
});

test("三种状态各有一份样式，且都挂在 .pf-collab 前缀下", () => {
  for (const state of ["default", "declared", "half"]) {
    assert.ok(
      css.includes('.pf-collab.pf-collab .dispatch-policy[data-state="' + state + '"]'),
      "缺 data-state=" + state + " 的样式",
    );
  }
  assert.ok(css.includes(".dispatch-fold"), "展开态要有自己的块");
  assert.ok(css.includes(".dispatch-rewrite"), "重写按钮是文字按钮，不该复用卡片按钮");
  /* 字号下限：这一块只允许 11px，徽标 10px 是唯一例外 */
  const barRules = css.slice(css.indexOf(".dispatch-bar"));
  const sizes = [...barRules.matchAll(/font-size:\s*([\d.]+)px/g)].map((hit) => Number(hit[1]));
  assert.ok(sizes.every((size) => size >= 10), "出现小于 10px 的字号：" + sizes.join(","));
  assert.ok(sizes.filter((size) => size === 10).length <= 2, "10px 只留给徽标与折叠箭头");
});
