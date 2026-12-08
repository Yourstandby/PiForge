/**
 * 破图根因的护栏（结构测试）。
 *
 * `lib/collab/attachment.ts` 是 "use client" + `@/...` 别名的浏览器模块，
 * node --test 直接 import 会解析失败，所以这里断言**源码形状** ——
 * 与 components/collab/TaskThread.test.ts 同一手法。
 *
 * 断的是 /api/files 的 type 参数：它的缺省值是 "list"，不带 ?type=read 就去
 * 做目录列举，返回的东西浏览器当不了图片。文件本身是好的（落盘与 WebP 编码都对），
 * 只有面板一直显示破图 —— 这条比"文件存在"更接近真实故障点。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const source = readFileSync(join(process.cwd(), "lib/collab/attachment.ts"), "utf8");

/** 只取 attachmentHref 这一个函数的函数体，避免被别的字符串误导。 */
function attachmentHrefBody(): string {
  const start = source.indexOf("export function attachmentHref(");
  assert.ok(start >= 0, "attachment.ts 里找不到 attachmentHref");
  const end = source.indexOf("\n}", start);
  assert.ok(end > start, "attachmentHref 函数体没闭合");
  return source.slice(start, end);
}

test("attachmentHref 必须带 ?type=read（缺了就是破图）", () => {
  assert.ok(
    attachmentHrefBody().includes("?type=read"),
    "attachmentHref 没有拼 type=read：/api/files 会走 list 分支，图片必然破图",
  );
});

test("attachmentHref 必须按段编码路径（分隔符不能被编码成 %2F）", () => {
  const body = attachmentHrefBody();
  assert.ok(body.includes("encodeURIComponent"), "路径没做 encodeURIComponent");
  assert.ok(body.includes("split("), "路径没有逐段处理，分隔符可能被编码");
});

test("注释里写明两个前置条件，避免下次又被当成纯拼接问题", () => {
  const start = source.lastIndexOf("/**", source.indexOf("export function attachmentHref("));
  const doc = source.slice(start, source.indexOf("export function attachmentHref("));
  assert.ok(doc.includes("type=read"), "注释没提 type=read");
  assert.ok(doc.includes("绝对路径"), "注释没提绝对路径要求");
});
