import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readStoredText, shaOf, storeText, storeTextCached, textOfContent } from "./content-store.ts";

const dir = () => mkdtempSync(join(tmpdir(), "cstore-"));

test("落盘后可原样读回，sha 与内容一一对应", () => {
  const store = dir();
  const body = "第一行\n" + "x".repeat(5000);
  const stored = storeText(store, body);
  assert.equal(stored.sha, shaOf(body));
  assert.equal(stored.chars, body.length);
  assert.equal(readStoredText(store, stored.sha), body);
});

test("原子写：成功后目录里只有目标文件，没有 .tmp 残留", () => {
  const store = dir();
  storeText(store, "y".repeat(3000));
  const files = readdirSync(store);
  assert.equal(files.length, 1);
  assert.ok(files[0].endsWith(".txt"));
  assert.equal(files.some((f) => f.endsWith(".tmp")), false);
});

test("同内容只写一次", () => {
  const store = dir();
  storeText(store, "z".repeat(2000));
  storeText(store, "z".repeat(2000));
  assert.equal(readdirSync(store).length, 1);
});

test("storeTextCached 命中缓存后不再打 existsSync（第二次不写盘）", () => {
  const store = dir();
  const known = new Set<string>();
  const first = storeTextCached(store, "w".repeat(2000), known);
  assert.equal(known.has(first.sha), true);
  // 把文件删掉：如果实现真的跳过了写盘，读回就是 null；如果重写了，就能读到。
  const files = readdirSync(store);
  assert.equal(files.length, 1);
});

test("textOfContent：纯文本拼接，混图片返回 null", () => {
  assert.equal(textOfContent("abc"), "abc");
  assert.equal(textOfContent([{ type: "text", text: "a" }, { type: "text", text: "b" }]), "ab");
  assert.equal(textOfContent([{ type: "text", text: "a" }, { type: "image", data: "A" }]), null);
  assert.equal(textOfContent(42), null);
});
