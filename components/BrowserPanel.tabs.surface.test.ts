/**
 * 结构护栏：内嵌浏览器多标签。
 *
 * 钉两件事：
 *   1. 面板有标签条的新建 / 切换 / 关闭入口（都走浏览器 IPC，不自己开 webview）；
 *   2. 三个标签 IPC 在主进程与 preload 两端都真的注册了 —— 只改一头等于点了没反应。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const read = (rel: string) => readFileSync(join(process.cwd(), rel), "utf8");
const panel = read("components/BrowserPanel.tsx");
const preload = read("electron/preload.ts");
const mainSrc = read("electron/main.ts");

test("浏览器面板有标签条：新建 / 切换 / 关闭", () => {
  assert.match(panel, /browserOpenTab/);
  assert.match(panel, /browserActivateTab/);
  assert.match(panel, /browserCloseTab/);
  assert.match(panel, /新建标签/);
  assert.match(panel, /关闭标签/);
});

test("弹窗打开时浏览器原生视图让位（WebContentsView 盖在 DOM 弹窗之上）", () => {
  assert.match(panel, /active && !covered/);
  assert.match(read("components/FilePanel.tsx"), /covered=\{browserCovered\}/);
  assert.match(read("components/Workbench.tsx"), /browserCovered=\{Boolean\(/);
  assert.match(read("components/Workbench.tsx"), /settingsModal/);
});
test("标签 IPC 三件套在主进程与 preload 都接上了", () => {
  for (const channel of ["browser:tab-open", "browser:tab-activate", "browser:tab-close"]) {
    assert.ok(mainSrc.includes(channel), "main 缺 " + channel);
    assert.ok(preload.includes(channel), "preload 缺 " + channel);
  }
});
