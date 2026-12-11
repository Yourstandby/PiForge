/**
 * `@` 触发判定与候选排序的单测。
 *
 * 纯函数住在 lib/collab/mention.ts，所以这里直接跑真实现（不用像 TaskThread
 * 那样断言源码形状）。判断错一次的后果很具体：邮箱 a@b.com 弹出候选，
 * 或者打了空格浮层还赖着不走。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  aliveMentions,
  dedupeMentionCandidates,
  filterMentionCandidates,
  mentionQueryAt,
  moveMentionCursor,
} from "./mention.ts";

test("行首的 @ 触发，query 为空", () => {
  assert.deepEqual(mentionQueryAt("@", 1), { start: 0, query: "" });
});

test("空白之后的 @ 触发，query 是已输入的部分", () => {
  /* "请 @ui"：下标 0=请 1=空格 2=@ 3=u 4=i，光标在 5（结尾）。 */
  assert.deepEqual(mentionQueryAt("请 @ui", 5), { start: 2, query: "ui" });
});

test("邮箱里的 @ 不触发（前面不是空白）", () => {
  assert.equal(mentionQueryAt("a@b.com", 7), null);
});

test("@ 之后打了空格就不算还在选人", () => {
  assert.equal(mentionQueryAt("@ui 继续", 6), null);
});

test("光标在 @ 之前时不该触发", () => {
  assert.equal(mentionQueryAt("@ui", 0), null);
});

test("往回只看 24 个字符：更早的 @ 不再生效", () => {
  const text = "@" + "x".repeat(40);
  assert.equal(mentionQueryAt(text, text.length), null);
});

test("候选按名字过滤，id 也能命中", () => {
  const agents = [
    { id: "seat:coder", name: "Coder" },
    { id: "seat:ui", name: "UI" },
  ];
  assert.deepEqual(filterMentionCandidates(agents, "ui").map((a) => a.name), ["UI"]);
  assert.deepEqual(filterMentionCandidates(agents, "coder").map((a) => a.name), ["Coder"]);
});

/**
 * 归档的不进默认候选（见 mention.ts 的 includeArchived）：它们接不了活。
 * 显式放行时仍按「在跑的在前面」排 —— 人真去翻旧账时，先给能干的。
 */
test("默认只列在跑的；显式放行时在跑的排前面", () => {
  const agents = [
    { id: "b", name: "Zed", archived: true },
    { id: "a", name: "Abe", archived: false },
  ];
  assert.deepEqual(filterMentionCandidates(agents, "").map((a) => a.name), ["Abe"]);
  assert.deepEqual(
    filterMentionCandidates(agents, "", { includeArchived: true }).map((a) => a.name),
    ["Abe", "Zed"],
  );
});

test("同名候选只留一个：两行一模一样的人只会让人选错", () => {
  const rows = [
    { id: "subagent:1", name: "Coder" },
    { id: "seat:coder", name: "Coder" },
    { id: "seat:ui", name: "UI" },
  ];
  const deduped = dedupeMentionCandidates(rows);
  assert.deepEqual(deduped.map((row) => row.id), ["subagent:1", "seat:ui"]);
});

test("去重不区分大小写与首尾空格", () => {
  const rows = [
    { id: "a", name: "UI" },
    { id: "b", name: " ui " },
  ];
  assert.equal(dedupeMentionCandidates(rows).length, 1);
});

test("键盘循环：末尾继续往下回到首项，首项往上回到末尾", () => {
  assert.equal(moveMentionCursor(2, 1, 3), 0);
  assert.equal(moveMentionCursor(0, -1, 3), 2);
  assert.equal(moveMentionCursor(0, 1, 0), 0);
});

test("正文里删掉 @名字 的人，提交前就不该再算收件人", () => {
  const rows = [
    { id: "seat:coder", name: "Coder" },
    { id: "seat:ui", name: "UI" },
  ];
  const kept = aliveMentions("@Coder 顺手改一下", rows);
  assert.deepEqual(kept.map((row) => row.id), ["seat:coder"]);
});

test("正文里一个 @ 都没有：一条提及都不发（否则板上多出没人提到的 assign）", () => {
  assert.deepEqual(aliveMentions("这条忘了删 chip", [{ id: "seat:coder", name: "Coder" }]), []);
});

test("正文里只剩名字没有 @ 也不算：认定的是 @名字 这段字，不是名字出现过", () => {
  assert.deepEqual(aliveMentions("Coder 做完了吗", [{ id: "seat:coder", name: "Coder" }]), []);
});
