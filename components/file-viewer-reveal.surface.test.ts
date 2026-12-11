/**
 * 结构护栏：右侧预览的「跳出应用」动作。
 *
 * 1. 预览工具栏必须能直接定位到文件地址 / 复制绝对路径，不必回文件树右键；
 * 2. 定位只能走 `electronAPI.revealPath`（主进程只做 showItemInFolder），
 *    渲染层绝不自己拿 `shell.openPath` —— 那等于给界面一个执行任意路径的开关。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
const read = (file: string) => readFileSync(join(root, file), "utf8");

test("预览工具栏给「到文件夹 / 复制路径」两个动作", () => {
  const viewer = read("components/FileViewer.tsx");
  assert.match(viewer, /revealApi\?\.\(absolutePath\)/, "定位要走 electronAPI.revealPath");
  assert.match(viewer, /navigator\.clipboard\.writeText\(absolutePath\)/, "复制的是绝对路径");
  assert.match(viewer, /t\("file\.revealShort"\)/, "定位按钮文案");
  assert.match(viewer, /t\("file\.copyPath"\)/, "复制按钮文案");
  // 预览可能拿到相对路径：定位/复制必须自己拼成绝对地址。
  assert.match(viewer, /const absolutePath =/, "必须自己算绝对路径");
});

test("渲染层不直接调用 shell.openPath（只允许主进程做定位）", () => {
  for (const file of ["components/FileViewer.tsx", "components/FileExplorer.tsx", "electron/preload.ts"]) {
    // 注释里可以提到它（记录「为什么不这么做」），真正的调用形态是带括号的。
    assert.equal(read(file).includes("shell.openPath("), false, `${file} 不得直接调用 shell.openPath`);
  }
});
