import test from "node:test";
import assert from "node:assert/strict";
import { detectEditors, openInEditor } from "./editor-open.ts";

test("探测：Windows 上 PATH 里的 code.cmd 能找到", () => {
  const found = detectEditors({
    platform: "win32",
    env: { Path: "C:\\Tools;C:\\Windows" },
    exists: (candidate) => candidate.endsWith("code.cmd"),
  });
  assert.deepEqual(found.map((editor) => editor.id), ["vscode"]);
  assert.match(found[0]!.command, /code\.cmd$/);
});

test("探测：默认安装路径（%LOCALAPPDATA%）也能命中", () => {
  const found = detectEditors({
    platform: "win32",
    env: { Path: "C:\\Windows", LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" },
    exists: (candidate) => candidate.includes("Microsoft VS Code") && !candidate.includes("Insiders"),
  });
  assert.deepEqual(found.map((editor) => editor.id), ["vscode"]);
});

test("探测：什么都没装就返回空数组（UI 据此隐藏入口，不是报错）", () => {
  for (const platform of ["win32", "darwin", "linux"] as const) {
    assert.deepEqual(detectEditors({ platform, env: {}, exists: () => false }), []);
  }
});

test("打开：参数非法 / 路径不存在 / 编辑器没装 都走返回值，不抛", () => {
  assert.deepEqual(openInEditor(123, "/x", { exists: () => true }), {
    ok: false,
    error: "invalid request",
  });
  assert.deepEqual(openInEditor("vscode", "/missing", { exists: () => false }), {
    ok: false,
    error: "path",
  });
  assert.deepEqual(
    openInEditor("vscode", "/repo", {
      platform: "linux",
      env: {},
      exists: (candidate) => candidate === "/repo",
    }),
    { ok: false, error: "editor" }
  );
});
