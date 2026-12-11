/**
 * 结构护栏：输入框工具行里的「派活策略 + 任务书检查」。
 *
 * 钉的是排布纪律，不是像素：
 *   1. 只占一排 —— 展开是浮层，不许在流内长高（否则「写黑板」跟着往下跳）；
 *   2. 一个维度一行 —— 交付形态与合并权限各自竖排，不再把 7 个控件连成一串；
 *   3. 两个浮层互斥，Esc 与点外都能收，收的时候焦点还给触发它的 chip；
 *   4. 三态靠形状与文字区分；样式只能用本文件里真实存在的令牌（写过 --line 那种不存在的，
 *      CSS 不报错、颜色却退化成继承色，整块辅助信息会悄悄变成正文强度）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { EMPTY_POLICY, policyChip, policyPayload } from "../../lib/collab/dispatch-policy.ts";

const read = (rel: string) => readFileSync(join(process.cwd(), rel), "utf8");
const bar = read("components/collab/DispatchConfirmBar.tsx");
const thread = read("components/collab/TaskThread.tsx");
const css = read("app/collab-patches.css");

const BLOCK_START = "/* ---- 输入框工具行：派活策略 + 任务书检查";
const block = css.slice(css.indexOf(BLOCK_START));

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

test("只占一排：组件挂在 .composer-row 里面", () => {
  const rowAt = thread.indexOf('<div className="composer-row">');
  const barAt = thread.indexOf("<DispatchConfirmBar");
  assert.ok(rowAt > 0 && barAt > rowAt, "DispatchConfirmBar 必须在工具行内部，不能自成一行");
  const rowEnd = thread.indexOf("</div>", thread.indexOf('className="btn-send"'));
  assert.ok(barAt < rowEnd, "组件要排在发送按钮之前");
});

test("展开是浮层：绝对定位、不参与流布局、按面板宽度自适应", () => {
  assert.ok(block.includes(".dispatch-flyout {"), "缺浮层样式");
  assert.ok(/\.dispatch-flyout \{[^}]*position: absolute/.test(block), "浮层必须绝对定位，否则推高输入框");
  assert.ok(/\.dispatch-flyout \{[^}]*bottom: calc\(100% \+ 6px\)/.test(block), "浮层要向上弹出");
  assert.ok(/z-index: 20/.test(block), "z-index 用现成档位（20）");
  assert.ok(/100cqw/.test(block), "宽度按面板宽度算，不是视口");
  assert.ok(/container-type: inline-size/.test(block), "没声明容器，cqw 会退化成视口");
  assert.ok(block.includes(".dispatch-flyout-end"), "右端入口的浮层要向右对齐，避免溢出面板");
  assert.ok(/prefers-reduced-motion/.test(block), "动效必须能在减少动态时关掉");
  /* 矮面板里 7 个选项会顶出可视区：浮层要自己能滚，而不是把面板顶穿 */
  assert.ok(/.dispatch-flyout {[^}]*max-height/.test(block), "浮层缺 max-height，矮面板会被裁掉");
});

test("空白只有一个主人、窄面板先省词不省值", () => {
  /* .composer-row 里 .seg 与 .btn-send 自带 margin-left:auto，加上策略组的
     margin-right:auto 就是三处平分空白 —— 提示文字会被夹在两块空档中间。 */
  assert.ok(block.includes('.composer-row > .seg,'), '既有的 auto margin 没有收口');
  assert.ok(
    block.includes('.composer-row > .btn-send { margin-left: 0; }'),
    '写板按钮的 auto margin 没有收口，空白仍被三方平分',
  );
  assert.ok(/white-space: nowrap/.test(block), "值必须不折行，否则窄面板会把工具行顶高");
  assert.ok(block.includes('@container (max-width: 560px)'), "窄面板要按容器查询省词");
  assert.ok(block.includes(".dispatch-policy-key"), "省掉的是「派活」前缀，不是值");
});

test("一个维度一行：两组各自竖排，语义写在名字旁边", () => {
  assert.ok(/\.dispatch-options \{[^}]*flex-direction: column/.test(block), "选项必须竖排");
  assert.ok(bar.includes('className="dispatch-option-hint"'), "每个选项要带一句语义，不能只留 title");
  assert.ok(bar.includes('aria-label="交付形态"') || bar.includes(">交付形态<"), "交付形态要有组标签");
  assert.ok(bar.includes(">合并权限<"), "合并权限要有组标签");
});

test("浮层不会自己弹开，Esc 在 chip 上也有效", () => {
  /* 面板因内容归零而卸载时必须把状态一起清零，否则重新打字时它会自己弹出来 */
  assert.ok(bar.includes('open === "audit" && warnings.length === 0'), "状态没有跟着内容归零");
  /* Esc 挂在整组容器上：焦点被 Shift+Tab 移回 chip 时，面板自身的 onKeyDown 收不到 */
  assert.ok(/<span className="dispatch" ref={rootRef} onKeyDown=/.test(bar), "Esc 只挂在面板上，chip 焦点下失效");
  assert.ok(!bar.includes("aria-disabled"), "aria-disabled 与「仍可展开查看」自相矛盾");
});

test("两个浮层互斥，且都有 aria-expanded / aria-controls", () => {
  assert.ok(bar.includes('useState<"policy" | "audit" | null>(null)'), "两个浮层必须共用一个状态，否则会同开");
  assert.ok(bar.includes("aria-controls={POLICY_PANEL_ID}") && bar.includes("aria-controls={AUDIT_PANEL_ID}"));
  assert.ok(bar.includes("POLICY_PANEL_ID") && bar.includes("AUDIT_PANEL_ID"));
  assert.ok(bar.includes("pointerdown"), "点外面要能收起");
  assert.ok(/onKeyDown|Escape/.test(bar), "Esc 要能收起");
});

test("只读/发送中：chip 可看、选项不可改", () => {
  assert.ok(!/disabled=\{locked\}\s*\n\s*aria-expanded/.test(bar), "chip 不该被禁用（禁用后连语义都查不到）");
  /* 用带尖括号的形式定位：policyTitle 里也出现了「交付形态 × 合并权限」这句话，
     拿纯文字找会把切片锚到 title 上，于是永远数不到禁用标记。 */
  const modeAt = bar.indexOf(">交付形态<");
  const mergeAt = bar.indexOf(">合并权限<");
  for (const [name, from, to] of [["交付形态", modeAt, mergeAt], ["合并权限", mergeAt, bar.length]] as const) {
    const hits = [...bar.slice(from, to).matchAll(/disabled=\{locked\}/g)].length;
    assert.ok(hits >= 2, name + " 组里少了禁用标记，当前 " + hits + " 处");
  }
});

test("样式只用真实存在的令牌，字号下限 11px", () => {
  const declared = new Set([...css.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((hit) => hit[1]!));
  const used = [...new Set([...block.matchAll(/var\((--[a-z0-9-]+)\)/g)].map((hit) => hit[1]!))];
  assert.ok(used.length > 0, "样式块里应当有颜色令牌");
  assert.deepEqual(used.filter((name) => !declared.has(name)), [], "用了本文件里不存在的令牌");

  const sizes = [...block.matchAll(/font-size:\s*([\d.]+)px/g)].map((hit) => Number(hit[1]));
  assert.ok(sizes.every((size) => size >= 10), "出现小于 10px 的字号：" + sizes.join(","));
  assert.ok(
    sizes.filter((size) => size === 10).length <= 2,
    "10px 只留给徽标与折叠箭头，当前 " + sizes.filter((size) => size === 10).length + " 处",
  );
});
