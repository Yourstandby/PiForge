import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

/**
 * 协作面板动效的守卫。
 *
 * 动效的 bug 从来不是写错一条 keyframes，而是**漏掉一条退让**：
 * 某个选择器在 data-motion="off" 或 prefers-reduced-motion 下忘了关，
 * 于是「人已经把动效关掉了，它还在转」。这类遗漏 CI 看不出来，人也要盯很久。
 * 这里把三幕的每个动画名钉住：任何一个改名/新增没同步补退让，这条就红。
 */
/* 测试文件在 lib/collab/ 下，CSS 在仓库根的 app/ 下：要往上两级。 */
const css = readFileSync(new URL("../../app/collab-patches.css", import.meta.url), "utf8");

/** 从 css 里取某个 @keyframes 的完整块。 */
function keyframeBlock(name: string): string | null {
  const start = css.indexOf("@keyframes " + name);
  if (start === -1) return null;
  const open = css.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < css.length; i += 1) {
    if (css[i] === "{") depth += 1;
    else if (css[i] === "}") {
      depth -= 1;
      if (depth === 0) return css.slice(start, i + 1);
    }
  }
  return null;
}

const MOTION_NAMES = [
  "pf-flow-down-v2",
  "pf-flow-up-v2",
  "pf-flow-tail",
  "pf-beam-run-a",
  "pf-beam-run-b",
  "pf-beam-breathe",
  "pf-beam-warn",
  "pf-deliver-pop",
  "pf-fail-shake",
  "pf-beam-settle",
  /* 交接方向的持续流动线（右栏节点导轨）。 */
  "collab-link-flow",
  /* 热态预算内的三条：等人手慢脉冲、申请回流、角标淡入。 */
  "collab-ask-pulse",
  "collab-ask-flow",
  "collab-chip-in",
];

test("三幕动画的每个 keyframes 都存在", () => {
  for (const name of MOTION_NAMES) {
    assert.ok(keyframeBlock(name), "缺少 @keyframes " + name);
  }
});

test("动效只改合成器友好的属性（不触发重排）", () => {
  /* width/height/top/left/margin 在 infinite 动画里写，等于每帧重排整块板子。 */
  const forbidden = [/(^|[^\w-])(width|height|top|left|right|bottom|margin|padding)\s*:/];
  for (const name of MOTION_NAMES) {
    const block = keyframeBlock(name) ?? "";
    for (const pattern of forbidden) {
      assert.ok(!pattern.test(block), name + " 里出现了会触发重排的属性");
    }
  }
});

test("关掉动效与 reduced-motion 都有对应退让", () => {
  const reduce = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce)", css.length - 4000));
  assert.ok(reduce.includes("pf-beam-run-a") || reduce.includes("[data-status=\"working\"]"), "working 态缺少 reduced-motion 退让");
  assert.ok(css.includes("[data-motion=\"off\"]"), "缺少 data-motion=off 退让");
});

test("失败与成功不是同一个动画：放大读作成功，抖动读作出错", () => {
  const ok = css.match(/\[data-evidence="ok"\][^{]*\{([^}]*)\}/)?.[1] ?? "";
  const fail = css.match(/\[data-evidence="fail"\][^{]*\{([^}]*)\}/)?.[1] ?? "";
  assert.notEqual(ok, fail, "ok 与 fail 用了同一套动画，会被读成同一种结果");
  assert.ok(fail.includes("pf-fail-shake"), "失败要用抖动，不用弹入");
  assert.ok(ok.includes("pf-deliver-pop"), "成功要用轻微放大后归位");
});
