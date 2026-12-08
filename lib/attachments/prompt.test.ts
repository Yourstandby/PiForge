import assert from "node:assert/strict";
import test from "node:test";
import { INLINE_TEXT_MAX_CHARS, assembleAttachmentPrompt, clampInlineText } from "./prompt.ts";

test("没有附件时返回空串，调用方可以直接拼", () => {
  assert.equal(assembleAttachmentPrompt({}), "");
  assert.equal(assembleAttachmentPrompt({ inlineFiles: [], diskPaths: [] }), "");
});

test("内联文本包在围栏里，带语言标记，且不出现 DLP 那句话", () => {
  const text = assembleAttachmentPrompt({ inlineFiles: [{ name: "run.log", text: "boom" }] });
  assert.match(text, /run.log/);
  assert.match(text, /```log/);
  assert.match(text, /boom/);
  assert.match(text, /完整/);
  assert.doesNotMatch(text, /DLP/);
});

test("落盘附件给的是路径清单 + DLP 出口，并要求不许凭文件名猜", () => {
  const text = assembleAttachmentPrompt({ diskPaths: [".pi/attachments/1-a.pdf", ".pi/attachments/2-b.xlsx"] });
  assert.match(text, /2 个/);
  assert.match(text, /- \.pi\/attachments\/1-a\.pdf/);
  assert.match(text, /read 工具读/);
  assert.match(text, /不要凭文件名猜/);
  assert.match(text, /DLP/);
  assert.match(text, /GET \/api\/files\//);
});

test("两种附件同时存在时内联在前、路径在后", () => {
  const text = assembleAttachmentPrompt({
    inlineFiles: [{ name: "a.csv", text: "x,y" }],
    diskPaths: [".pi/attachments/b.pdf"],
  });
  assert.ok(text.indexOf("a.csv") < text.indexOf("b.pdf"));
});

test("clampInlineText 截断时给出标记，不静默丢内容", () => {
  const short = clampInlineText("abc");
  assert.deepEqual(short, { text: "abc", truncated: false });
  const long = clampInlineText("x".repeat(INLINE_TEXT_MAX_CHARS + 10));
  assert.equal(long.truncated, true);
  assert.equal(long.text.length, INLINE_TEXT_MAX_CHARS);
  const text = assembleAttachmentPrompt({ inlineFiles: [{ name: "huge.log", ...long }] });
  assert.match(text, /已截断/);
  assert.match(text, /要全文就用 read/);
});
