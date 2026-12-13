import test from "node:test";
import assert from "node:assert/strict";

import { looksLikeFile, resolveFileRef } from "./file-ref.ts";

/**
 * 「哪些行内代码算文件」是这个功能最容易被骂的地方：
 * 漏了 → 该点的点不动；多了 → `useState`、`=== 0` 这些词全变成文件入口。
 */
const CWD = "D:\\Pi\\PiForge";

test("带路径的行内代码解析成绝对路径", () => {
  const ref = resolveFileRef("app/t3.css", CWD);
  assert.deepEqual(ref, {
    path: "D:/Pi/PiForge/app/t3.css",
    name: "t3.css",
    label: "app/t3.css",
  });
});

test("裸文件名只有带扩展名才算文件", () => {
  assert.equal(resolveFileRef("t3.css", CWD)?.path, "D:/Pi/PiForge/t3.css");
  assert.equal(resolveFileRef("useState", CWD), null);
  assert.equal(resolveFileRef("app", CWD), null);
  assert.equal(resolveFileRef("1.5", CWD), null);
  assert.equal(resolveFileRef("=== 0", CWD), null);
});

test("带行号的引用把行号一起带出去", () => {
  const ref = resolveFileRef("components/ChatSurface.tsx:42", CWD);
  assert.equal(ref?.name, "ChatSurface.tsx");
  assert.equal(ref?.line, 42);
});

test("绝对路径不依赖 cwd，裸文件名没有 cwd 时不做猜测", () => {
  assert.equal(resolveFileRef("D:/Pi/PiForge/app/t3.css")?.path, "D:/Pi/PiForge/app/t3.css");
  assert.equal(resolveFileRef("t3.css", null), null);
});

test("@ 前缀是显式文件标记，chip 上不显示 @", () => {
  const ref = resolveFileRef("@src/index.ts", CWD);
  assert.equal(ref?.label, "src/index.ts");
  assert.equal(ref?.path, "D:/Pi/PiForge/src/index.ts");
});

test("looksLikeFile 的边界", () => {
  assert.equal(looksLikeFile("src/a.ts"), true);
  assert.equal(looksLikeFile("a.ts"), true);
  assert.equal(looksLikeFile("a"), false);
  assert.equal(looksLikeFile("package"), false);
  assert.equal(looksLikeFile("v1.2.3"), false);
});
