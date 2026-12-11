/**
 * 结构护栏：贴进协作消息里的图，必须在**每一个形状分支**都变成缩略图。
 *
 * 踩过的坑：缩略图原先只挂在 Block() 最后那条正文分支上，而「等你批」/ 代码块 /
 * 语气块(note) / 记录行(record) 四条分支都是 early return —— 「贴图 + 一句话」
 * 正好落进 note 分支，整组图被吞，人看到的就是「图没贴上」。
 * 左栏流水先踩过同一个坑（claim / task / grant 短记录），右栏这里又漏了一遍，
 * 所以用计数 + 逐分支检查钉住：以后新增形状分支忘了挂附件条，这条测试就红。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const thread = readFileSync(join(process.cwd(), "components/collab/TaskThread.tsx"), "utf8");

/** 附件条的唯一合法调用形状：item + cwd + 看图回调，三者缺一个都会退化成破图/不能翻页。 */
const STRIP = "<RecordAttachments item={item} cwd={cwd} onPreviewImages={onPreviewImages} />";

/** Block() 里所有会 early return 的形状分支。新增分支必须一起进这张表。 */
const BRANCHES: readonly (readonly [string, string])[] = [
  ["if (approval) {", "等你批（人审提问）"],
  /* 顺序必须与文件里的分支顺序一致：这张表是按相邻两项切片找 body 的。 */
  ["if ((item.refs ?? []).some((ref) => ref.trim() === BOARD_SCOPE_NUDGE_REF)) {", "范围被拦下的催办（卡上带一键重派）"],
  ["if (dispatchMiss) {", "派活没落地（认不出席位 / 拉起失败）"],
  ["if (item.mergedInto !== undefined) {", "派活回执（已并入那条派活）"],
  ['if (kind === "artifact" && item.text.includes("\\n")) {', "代码块（多行 artifact）"],
  ['if (shape === "note") {', "语气块 note（贴图 + 一句话的常见形态）"],
  ['if (shape === "record") {', "记录行 record（claim / task / grant）"],
];

/** 从分支起点截到下一个分支起点：只在分支自己的 body 里找附件条。 */
function branchBody(start: string, end: string | null): string {
  const from = thread.indexOf(start);
  assert.notEqual(from, -1, `找不到分支起点，TaskThread 结构变了，请同步这张护栏：${start}`);
  const to = end === null ? thread.length : thread.indexOf(end, from + start.length);
  assert.notEqual(to, -1, `找不到分支终点：${end}`);
  return thread.slice(from, to as number);
}

test("每个形状分支都挂着附件条，贴图不会整组被吞", () => {
  for (let i = 0; i < BRANCHES.length; i += 1) {
    const [start, label] = BRANCHES[i]!;
    const end = BRANCHES[i + 1]?.[0] ?? null;
    assert.equal(branchBody(start, end).includes(STRIP), true, `${label} 分支没挂附件条：这条分支 return 之后贴图整组消失`);
  }
  /* 最后那条正文分支（refs / 长文本）也要挂：老代码只有这一条是对的，不能改回去。 */
  assert.equal(thread.split(STRIP).length - 1, 8, "Block() 一共八个 return 分支，每个都必须挂附件条");
});

test("派活明细在每条形状分支里都画，不被分支吞掉", () => {
  /* 结构化字段才是可执行部分：note / record 分支里漏画等于「派给谁、碰哪些文件」只剩散文。 */
  assert.equal(thread.split("<AssignRows").length - 1, 3, "note / record / 默认三条分支都要画派活明细");
  assert.equal(thread.includes("<AssignRows assign={item.assign} lead />"), true, "默认分支里明细要置顶在正文之前");
});

test("范围卡的两条出口都接上了：直接重派 + 填进输入框", () => {
  /* 只有「重派」是个假出口：候选范围是机器猜的，人最常见的动作是先改再发。 */
  const card = thread.slice(thread.indexOf("<ScopeNudgeCard"), thread.indexOf("/>", thread.indexOf("<ScopeNudgeCard")));
  assert.equal(card.includes("onRepost"), true, "范围卡要能直接重派");
  assert.equal(card.includes("onPrefill={onPrefillDraft}"), true, "范围卡要能把草稿填回输入框");
  /* 填草稿必须真的落在输入框的 state 上，并且清掉 mention：正文里已经写了 @席位。 */
  assert.equal(thread.includes("setText(draft);"), true);
  assert.equal(thread.includes("setMentions([]);"), true);
});

test("附件条只认绝对路径：cwd 必须一路传到 /api/files", () => {
  /* 附件落在 .pi/collab-attachments，不在 public 下；相对路径会被 /api/files 当成盘符根 → 404 破图。 */
  assert.equal(thread.includes("const href = attachmentHref(cwd, file.path);"), true);
  /* 点缩略图交给外层查看器，并且给的是「本条记录里的整组图」，查看器里才能 ← → 翻。 */
  assert.equal(thread.includes("images.map((row) => ({ src: attachmentHref(cwd, row.path), name: row.name }))"), true);
  /* 非图附件不能只剩一行名字都点不开：走 record-ref 链接直接开原文件。 */
  assert.equal(thread.includes('className="record-ref"'), true);
  /* 没有附件时不能渲染空壳（空 div 会吃掉布局里的间距）。 */
  assert.equal(thread.includes("if (files.length === 0) return null;"), true);
});

test("计量要写清口径：本段 N 轮 / 本轮，不能只藏在 title 里", () => {
  /* 段值与单轮并排在同一列，长得一模一样就会被当成同一个口径，读者必然觉得算错了。 */
  assert.equal(thread.includes('const meterScope: "turn" | "segment" = turnMeter ? "turn" : "segment";'), true);
  assert.equal(thread.includes('t("collab.meter.turn")'), true);
  assert.equal(thread.includes('t("collab.meter.segment", { count: String(segmentTurnCount) })'), true);
  assert.equal(thread.includes('t("collab.meter.segmentPlain")'), true, "整段没有轮次时也要有字，不能留空前缀");
  /* 段里的轮次数来自这一段的 items，不能拿全流去数。 */
  assert.equal(thread.includes("const segmentTurns: number[] = segmentItems.map((list) => {"), true);
});
