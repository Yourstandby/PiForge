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

const BLOCK_START = "/* ---- 派活策略 + 任务书审计";
const block = css.slice(css.indexOf(BLOCK_START));

test("三种状态各有一份样式，且都挂在 .pf-collab 前缀下", () => {
  for (const state of ["default", "declared", "half"]) {
    assert.ok(
      block.includes('.dispatch-policy[data-state="' + state + '"]'),
      "缺 data-state=" + state + " 的样式",
    );
  }
  assert.ok(block.includes(".dispatch-fold"), "展开态要有自己的块");
  assert.ok(block.includes(".dispatch-rewrite"), "重写按钮是文字按钮，不该复用卡片按钮");
});

test("只读/发送中：策略按钮可看、组内按钮不可改", () => {
  /* 查看不是修改：策略按钮不能 disabled（否则语义只活在 title 里，disabled 还不弹 tooltip） */
  assert.ok(!bar.includes("disabled={locked}\n          title={policyTitle}"), "策略按钮不该被禁用");
  assert.ok(bar.includes("aria-disabled={locked || undefined}"), "禁用理由要通过 aria-disabled 表达");
  /* 真正的修改闸门在每组按钮上：两组各要有一个「不声明」+ 一个 map 出来的按钮带 disabled。
     按源码判而不是按渲染结果判 —— node:test 里没有 DOM。 */
  const modeGroup = bar.slice(bar.indexOf('aria-label="交付形态"'), bar.indexOf('aria-label="合并权限"'));
  const mergeGroup = bar.slice(bar.indexOf('aria-label="合并权限"'));
  for (const [name, group] of [["交付形态", modeGroup], ["合并权限", mergeGroup]] as const) {
    const hits = [...group.matchAll(/disabled=\{locked\}/g)].length;
    assert.ok(hits >= 2, name + " 组里少了 disabled（不声明 1 枚 + 选项 1 枚），当前 " + hits + " 处");
  }
});

test("样式只用真实存在的令牌，字号下限 11px", () => {
  /* 这一条是给「猜变量名」立的护栏：写了不存在的 --line / --ink-muted 时，
     border-color 退化成 currentColor、color 退化成继承正文色 —— 整块辅助信息
     会悄悄变成正文强度，而测试、类型检查、CSS 审计全都不报。 */
  const declared = new Set([...css.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((hit) => hit[1]!));
  const used = [...new Set([...block.matchAll(/var\((--[a-z0-9-]+)\)/g)].map((hit) => hit[1]!))];
  assert.ok(used.length > 0, "样式块里应当有颜色令牌");
  assert.deepEqual(
    used.filter((name) => !declared.has(name)),
    [],
    "用了本文件里不存在的令牌",
  );

  const sizes = [...block.matchAll(/font-size:\s*([\d.]+)px/g)].map((hit) => Number(hit[1]));
  assert.ok(sizes.every((size) => size >= 10), "出现小于 10px 的字号：" + sizes.join(","));
  /* 10px 只留给「默认」徽标与折叠箭头这两处标记，正文一律 ≥11 */
  assert.ok(
    sizes.filter((size) => size === 10).length <= 2,
    "10px 只留给徽标与折叠箭头，当前 " + sizes.filter((size) => size === 10).length + " 处",
  );
});
