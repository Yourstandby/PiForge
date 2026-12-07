import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { archiveMessages, renderArchiveSection } from "./compaction-archive.ts";

const toolMsg = (text: string, toolName = "bash") => ({ role: "toolResult", toolName, content: [{ type: "text", text }] }) as never;

test("大工具结果原文落盘，索引带路径 / 字符数 / 首行预览", () => {
  const storeDir = join(mkdtempSync(join(tmpdir(), "arch-")), "ctx");
  const body = "第一行摘要\n" + "x".repeat(5000);
  const result = archiveMessages([toolMsg(body)], { storeDir, minChars: 1000 });
  assert.equal(result.entries.length, 1);
  assert.equal(result.entries[0].chars, body.length);
  assert.equal(result.entries[0].toolName, "bash");
  assert.ok(result.entries[0].preview.startsWith("第一行摘要"));
  assert.equal(readFileSync(result.entries[0].path, "utf8"), body);

  const section = renderArchiveSection(result.entries);
  assert.ok(section.includes(result.entries[0].path));
  assert.ok(section.includes(`${body.length} 字符`), "索引里要写出正文字符数");
});

test("同正文只落一个文件（sha 去重）", () => {
  const storeDir = join(mkdtempSync(join(tmpdir(), "arch-dup-")), "ctx");
  const body = "y".repeat(3000);
  const result = archiveMessages([toolMsg(body), toolMsg(body)], { storeDir, minChars: 1000 });
  assert.equal(result.entries.length, 2);
  assert.equal(result.entries[0].sha, result.entries[1].sha);
  assert.equal(readdirSync(storeDir).length, 1);
});

test("小结果与非工具消息不进档案", () => {
  const storeDir = join(mkdtempSync(join(tmpdir(), "arch-small-")), "ctx");
  const result = archiveMessages(
    [
      toolMsg("短"),
      { role: "user", content: [{ type: "text", text: "x".repeat(5000) }] } as never,
      { role: "assistant", content: [{ type: "text", text: "x".repeat(5000) }] } as never,
    ],
    { storeDir, minChars: 1000 },
  );
  assert.equal(result.entries.length, 0);
});

test("混图片的结果不归档（会丢二进制）", () => {
  const storeDir = join(mkdtempSync(join(tmpdir(), "arch-img-")), "ctx");
  const message = {
    role: "toolResult",
    content: [{ type: "text", text: "x".repeat(5000) }, { type: "image", data: "AAA", mimeType: "image/png" }],
  } as never;
  assert.equal(archiveMessages([message], { storeDir, minChars: 1000 }).entries.length, 0);
});

test("maxEntries 封顶，摘要不会被索引撑爆", () => {
  const storeDir = join(mkdtempSync(join(tmpdir(), "arch-max-")), "ctx");
  const messages = Array.from({ length: 10 }, (_, i) => toolMsg(`r${i}` + "z".repeat(3000)));
  assert.equal(archiveMessages(messages, { storeDir, minChars: 1000, maxEntries: 3 }).entries.length, 3);
});

test("空索引导出空串（不塞空标题）", () => {
  assert.equal(renderArchiveSection([]), "");
});
