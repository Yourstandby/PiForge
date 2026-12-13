import assert from "node:assert/strict";
import { test } from "node:test";

import { toHtml } from "hast-util-to-html";

import { renderChatMarkdownHast } from "./index.ts";

const html = (source: string, options?: Parameters<typeof renderChatMarkdownHast>[1]) =>
  toHtml(renderChatMarkdownHast(source, options)).replace(/\s+/g, " ").trim();

test("中文强调紧跟标点也能闭合", () => {
  assert.equal(html("这是**加粗**（括号）和*斜体*，标点。"), "<p>这是<strong>加粗</strong>（括号）和<em>斜体</em>，标点。</p>");
});

test("GFM 告警块带 data-alert", () => {
  assert.match(html("> [!NOTE]\n> 提醒"), /data-alert="note"/);
});

test("手写的有序列表号码不被重排", () => {
  assert.match(html("3. 三\n4. 四"), /<ol start="3">/);
});

test("Windows 路径与 file:line 不被拆成 autolink", () => {
  const out = html("C:\\Users\\a\\b.md 和 ./src/a.ts:12");
  assert.equal(out.includes("<a"), false, out);
  assert.match(out, /C:\\Users\\a\\b\.md/);
});

test("行首空白与单波浪号在 user 变体下保真", () => {
  assert.equal(html("~50 元", { variant: "user" }).includes("<del>"), false);
  assert.match(html(" 缩进行", { variant: "user" }), /缩进行/);
});

test("清洗掉脚本与事件属性", () => {
  const out = html('<img src=x onerror=alert(1)><script>alert(1)</script>**ok**');
  assert.equal(out.includes("onerror"), false, out);
  assert.equal(out.includes("<script"), false, out);
  assert.match(out, /<strong>ok<\/strong>/);
});

test("数学公式仍由 katex 渲染", () => {
  assert.match(html("行内 $a^2$"), /class="katex"/);
});

test("管道实例按选项复用", async () => {
  const { createChatMarkdownProcessor } = await import("./index.ts");
  assert.equal(createChatMarkdownProcessor(), createChatMarkdownProcessor({ variant: "assistant" }));
  assert.notEqual(createChatMarkdownProcessor(), createChatMarkdownProcessor({ breaks: true }));
});
