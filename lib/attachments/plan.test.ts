import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_ATTACHMENT_BYTES,
  TEXT_INLINE_MAX_BYTES,
  isInsideWorkspace,
  isTextFileLike,
  resolveFilePlan,
} from "./plan.ts";

test("isInsideWorkspace 认工作区内外的路径（大小写与斜杠都要归一）", () => {
  assert.equal(isInsideWorkspace("D:/proj/src/a.ts", "D:/proj"), true);
  assert.equal(isInsideWorkspace("D:\\proj\\src\\a.ts", "D:/proj"), true);
  assert.equal(isInsideWorkspace("d:/PROJ/src/a.ts", "D:/proj/"), true);
  assert.equal(isInsideWorkspace("D:/proj-other/a.ts", "D:/proj"), false);
  assert.equal(isInsideWorkspace("D:/other/a.ts", "D:/proj"), false);
  assert.equal(isInsideWorkspace("D:/proj/a.ts", ""), false);
});

test("isTextFileLike：MIME 优先，扩展名兜底（拖拽常常没 MIME）", () => {
  assert.equal(isTextFileLike("a.bin", "text/plain"), true);
  assert.equal(isTextFileLike("run.log", ""), true);
  assert.equal(isTextFileLike("data.CSV", undefined), true);
  assert.equal(isTextFileLike("a.pdf", "application/pdf"), false);
  assert.equal(isTextFileLike("a.xlsx", ""), false);
  assert.equal(isTextFileLike("README", ""), false);
});

test("工作区内的文件只做引用，不落盘", () => {
  assert.deepEqual(
    resolveFilePlan({ name: "a.ts", size: 2048, absolutePath: "D:/proj/src/a.ts", cwd: "D:/proj" }),
    { medium: "reference", path: "src/a.ts" },
  );
  /* 引用是零成本的：再大的文件也不该被大小上限拦住。 */
  assert.deepEqual(
    resolveFilePlan({
      name: "big.bin",
      size: MAX_ATTACHMENT_BYTES * 3,
      absolutePath: "D:/proj/big.bin",
      cwd: "D:/proj",
    }),
    { medium: "reference", path: "big.bin" },
  );
});

test("工作区外的小文本内联，绕开磁盘也省一次 read", () => {
  assert.deepEqual(resolveFilePlan({ name: "run.log", size: 900, cwd: "D:/proj" }), { medium: "inline-text" });
  /* 没有工作区也能内联：内联根本不需要落盘地。 */
  assert.deepEqual(resolveFilePlan({ name: "notes.md", size: 100, cwd: null }), { medium: "inline-text" });
});

test("工作区外的二进制要落盘", () => {
  assert.deepEqual(resolveFilePlan({ name: "a.pdf", size: 4096, cwd: "D:/proj" }), { medium: "disk" });
  /* 文本但太大：内联会吃光上下文，退回落盘让模型按需读。 */
  assert.deepEqual(
    resolveFilePlan({ name: "huge.log", size: TEXT_INLINE_MAX_BYTES + 1, cwd: "D:/proj" }),
    { medium: "disk" },
  );
});

test("超过体积上限直接判不可用，绝不试着写进去", () => {
  assert.deepEqual(
    resolveFilePlan({ name: "a.zip", size: MAX_ATTACHMENT_BYTES + 1, cwd: "D:/proj" }),
    { medium: "unusable", reason: "too-large" },
  );
});

test("没有工作区时二进制退回绝对路径引用，拿不到路径才算不可用", () => {
  assert.deepEqual(
    resolveFilePlan({ name: "a.pdf", size: 4096, absolutePath: "C:/Users/x/Desktop/a.pdf", cwd: null }),
    { medium: "reference", path: "C:/Users/x/Desktop/a.pdf" },
  );
  assert.deepEqual(
    resolveFilePlan({ name: "a.pdf", size: 4096, cwd: null }),
    { medium: "unusable", reason: "no-workspace" },
  );
});
