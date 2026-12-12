import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { dropSideFor, moveTab, moveTabGrouped, orderTabsByProject, projectKeyOf } from "./tab-order.ts";

const tabs = [
  { key: "a", title: "A" },
  { key: "b", title: "B" },
  { key: "c", title: "C" },
];
const keys = (list: ReadonlyArray<{ key: string }>) => list.map((tab) => tab.key);

test("拖到目标标签左半边 = 插到它前面，右半边 = 插到它后面", () => {
  assert.deepEqual(keys(moveTab(tabs, "c", "a", "before")), ["c", "a", "b"]);
  assert.deepEqual(keys(moveTab(tabs, "a", "c", "after")), ["b", "c", "a"]);
});

test("顺序没变的拖动也返回新数组，但内容不变", () => {
  assert.deepEqual(keys(moveTab(tabs, "a", "a", "before")), ["a", "b", "c"]);
  assert.deepEqual(keys(moveTab(tabs, "a", "b", "before")), ["a", "b", "c"]);
  // 真的挪动了就不该「没变化」：a 拖到 b 后面 = [b, a, c]
  assert.deepEqual(keys(moveTab(tabs, "a", "b", "after")), ["b", "a", "c"]);
});

test("未知 key 一律原样返回，不吞标签", () => {
  assert.deepEqual(keys(moveTab(tabs, "zzz", "a", "before")), ["a", "b", "c"]);
  assert.deepEqual(keys(moveTab(tabs, "a", "zzz", "after")), ["a", "b", "c"]);
  assert.deepEqual(keys(moveTab([], "a", "b", "before")), []);
});

test("拖动只换位置，对象引用照旧（ChatSurface 不会重新挂载）", () => {
  const moved = moveTab(tabs, "c", "a", "before");
  assert.equal(moved[0], tabs[2]);
  assert.equal(moved[1], tabs[0]);
});

test("落点是左半边还是右半边", () => {
  assert.equal(dropSideFor(100, 100, 200), "before");
  assert.equal(dropSideFor(199, 100, 200), "before");
  assert.equal(dropSideFor(200, 100, 200), "after");
  assert.equal(dropSideFor(260, 100, 200), "after");
});


test("orderTabsByProject：同项目聚在一起，组序按首次出现", () => {
  const list = [
    { key: "a1", cwd: "D:/repo-a" },
    { key: "b1", cwd: "D:/repo-b" },
    { key: "a2", cwd: "D:/repo-a/" },
    { key: "c1", cwd: "D:/repo-c" },
    { key: "b2", cwd: "D:\\repo-b" },
  ];
  // D:/repo-a 与 D:/repo-a/ 归一化后同组；b 的两种分隔符同理
  const byProject = (tab: { cwd: string }) => projectKeyOf(tab.cwd);
  assert.deepEqual(keys(orderTabsByProject(list, byProject)), ["a1", "a2", "b1", "b2", "c1"]);
  assert.deepEqual(keys(orderTabsByProject(orderTabsByProject(list, byProject), byProject)), ["a1", "a2", "b1", "b2", "c1"]);
});

test("moveTabGrouped：同组内只调单个标签", () => {
  const list = [
    { key: "a1", cwd: "D:/a" },
    { key: "a2", cwd: "D:/a" },
    { key: "a3", cwd: "D:/a" },
    { key: "b1", cwd: "D:/b" },
  ];
  assert.deepEqual(
    keys(moveTabGrouped(list, (tab) => projectKeyOf(tab.cwd), "a3", "a1", "before")),
    ["a3", "a1", "a2", "b1"],
  );
});

test("moveTabGrouped：跨项目拖动整组，项目归属不变", () => {
  const list = [
    { key: "a1", cwd: "D:/a" },
    { key: "a2", cwd: "D:/a" },
    { key: "b1", cwd: "D:/b" },
    { key: "c1", cwd: "D:/c" },
  ];
  // a 组拖到 c 之后：整组搬家，组内顺序保留
  const byProject = (tab: { cwd: string }) => projectKeyOf(tab.cwd);
  assert.deepEqual(keys(moveTabGrouped(list, byProject, "a1", "c1", "after")), ["b1", "c1", "a1", "a2"]);
  // c 组拖到 b 之前
  assert.deepEqual(keys(moveTabGrouped(list, byProject, "c1", "b1", "before")), ["a1", "a2", "c1", "b1"]);
});
test("标签栏接线：可拖动 + 宿主接住排序 + 两种语言都有提示", () => {
  const root = process.cwd();
  const bar = readFileSync(join(root, "components/SessionTabBar.tsx"), "utf8");
  assert.ok(bar.includes("onReorder?: (fromKey: string, toKey: string, side: TabDropSide) => void;"));
  assert.ok(bar.includes("draggable={reorderable}"), "标签要声明可拖动");
  assert.ok(bar.includes("onDragStart") && bar.includes("onDrop"), "要有拖起与放下");
  assert.ok(bar.includes("dropSideFor("), "落点要用统一的左/右半判断");

  const workbench = readFileSync(join(root, "components/Workbench.tsx"), "utf8");
  assert.ok(/const reorderTabs = useCallback\(/.test(workbench), "宿主要有排序入口");
  assert.ok(workbench.includes("onReorder={reorderTabs}"), "标签栏要接到排序入口");
  assert.ok(workbench.includes("moveTabGrouped("), "排序走纯函数：同组调单个标签，跨组移动整组");
  assert.ok(
    workbench.includes("projectKeyOf(tab.session?.cwd ?? tab.newSessionCwd)"),
    "项目归属按会话 cwd 算，不看标题",
  );
  // 分组渲染的守卫：标签条必须按项目分块，组首才写项目名。
  assert.ok(bar.includes("orderTabsByProject("), "标签条要按项目分组渲染");
  assert.ok(bar.includes("isGroupHead"), "组首才显示项目名");
  assert.ok(bar.includes("projectTintStyle("), "项目色点与左栏同源");

  const dict = readFileSync(join(root, "lib/i18n/dictionaries.ts"), "utf8");
  assert.equal(dict.match(/"tabs\.dragHint"/g)?.length, 2, "中英各一条");
});
