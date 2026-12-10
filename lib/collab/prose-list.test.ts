/**
 * 协作页结论气泡的列表渲染回归。
 *
 * 用户截图里那段话被画成：列表上方残留半句「计——」，列表后面多出一整段空白。
 * 根因不是 CSS，也不在渲染层，而是「结论句 + 有序列表」在交给 markdown 之前
 * 变成了同一段：markdown 只在行首认块级列表，被并进段落的 `1.` `2.` 就退化成
 * 行内文字，换行点由浏览器决定 —— 序号于是被拆到了行首以外的地方。
 *
 * 这里锁三件事：引导句完整保留、有序列表是一个块且两项都在、不出现空块。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeProse } from "./prose.ts";
import { previewOf } from "./preview.ts";

/** 用户截图里那段真实文本（引导句 + 两项有序列表）。 */
const REAL =
  "判据只有三行，够用：\n" +
  "1. `git status --short` 里未提交文件数，且本会话已触碰文件数；\n" +
  '2. 目标路径是否落在"他人正在改"的文件集（黑板 `claim` 记录）。';

/** 按空行切块 —— 与 markdown 的块级切分一致。 */
function blocksOf(text: string): string[] {
  return text
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .filter((block) => block.length > 0);
}

test("结论句 + 有序列表：引导句完整，不出现孤立残片", () => {
  const out = normalizeProse(REAL);
  const blocks = blocksOf(out);
  assert.equal(out.startsWith("判据只有三行，够用："), true, "引导句原样在最前：" + out);
  assert.equal(blocks[0], "判据只有三行，够用：", "第一块就是完整的引导句，不是它的一截");
  for (const block of blocks) {
    assert.notEqual(block.trim(), "", "不允许出现空块");
    assert.equal(block.length > 2, true, "不允许出现一两个字的残片块：" + JSON.stringify(block));
  }
});

test("结论句 + 有序列表：列表是一个块，两项都在里面", () => {
  const blocks = blocksOf(normalizeProse(REAL));
  const lists = blocks.filter((block) => /^\d+\.\s/.test(block));
  assert.equal(lists.length, 1, "整段列表必须合成一块：" + JSON.stringify(blocks));
  const items = lists[0]!.split("\n");
  assert.equal(items.length, 2, "两项各占一行：" + JSON.stringify(lists[0]));
  assert.equal(items[0]!.startsWith("1. `git status --short`"), true, items[0]!);
  assert.equal(items[1]!.startsWith("2. 目标路径是否落在"), true, items[1]!);
});

test("引导句与列表被挤在同一行时也要切开", () => {
  const glued = "判据只有三行，够用：1. `git status --short` 里未提交文件数；2. 目标路径是否落在他人文件集。";
  const blocks = blocksOf(normalizeProse(glued));
  assert.equal(blocks[0], "判据只有三行，够用：", "引导句单独成块：" + JSON.stringify(blocks));
  assert.equal(/^1\.\s/.test(blocks[1] ?? ""), true, "第二块以序号开头：" + JSON.stringify(blocks));
  assert.equal(blocks.length, 2, "只有两块，没有第三个空块：" + JSON.stringify(blocks));
});

test("不产生空块：多余空行被折叠，首尾空白被去掉", () => {
  const out = normalizeProse("甲\n\n\n\n乙\n\n\n");
  assert.equal(out, "甲\n\n乙");
  assert.equal(blocksOf(out).length, 2);
  assert.equal(blocksOf(normalizeProse(REAL)).every((block) => block.trim() !== ""), true);
});

test("折叠预览不在引导句里硬切：宁可只留结论句，也不把列表拆成半句", () => {
  /* 一段长正文把预算吃光，列表挤不进预览。 */
  const long = "判据只有三行，够用：\n" + "补".repeat(430) + "\n\n1. 甲项\n2. 乙项";
  const preview = previewOf(long, 420);
  assert.equal(preview.includes("1. 甲项"), false, "列表挤不进就不显示，别只显示一半：" + preview.slice(-20));
  /* 前面攒得太少时按行挤进来：要么是结论句（末尾是冒号），要么是长段落的头截到句号。
     两种都不能是半句话 + 半个列表。 */
  assert.equal(/[：。]$/u.test(preview), true, "预览收在完整句子上：" + preview.slice(-6));
});

test("挤在同一行的引导句 + 列表在预览里也能按整块切开", () => {
  const glued = "判据只有三行，够用：1. `git status --short` 里未提交文件数；2. 目标路径是否落在他人文件集。";
  const preview = previewOf(glued, 20);
  assert.equal(preview, "判据只有三行，够用：", "预算只够结论句时就只留结论句：" + preview);
});

test("截断不切在 UTF-16 代理对中间（不留下渲染成空白的半个字符）", () => {
  /* 419 个汉字 + 限 420：旧实现取 slice(0,420) 的最后一个码元正好是 emoji 的高位代理。 */
  const out = previewOf("甲".repeat(419) + "😀", 420);
  const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(out);
  assert.equal(lone, false, "预览里不允许出现孤立代理码元：" + JSON.stringify(out.slice(-4)));
  assert.equal(out.endsWith("甲"), true, out.slice(-4));
});
