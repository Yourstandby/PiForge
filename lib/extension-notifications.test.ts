import test from "node:test";
import assert from "node:assert/strict";
import {
  dismissExtensionNotification,
  getExtensionNotifications,
  pushExtensionNotification,
  resetExtensionNotifications,
  setAnnouncedSkills,
  subscribeExtensionNotifications,
} from "./extension-notifications.ts";

/**
 * 通知抽屉是模块级单例（useSyncExternalStore 的快照），
 * 这里只钉住四条不变式：追加、同文案合并、容量上限、订阅/退订。
 */
test.beforeEach(() => {
  resetExtensionNotifications();
  setAnnouncedSkills([]);
});

test("push 追加一条并带上严重度与时间戳", () => {
  pushExtensionNotification("started bg #1", "info");
  const items = getExtensionNotifications();
  assert.equal(items.length, 1);
  assert.equal(items[0].message, "started bg #1");
  assert.equal(items[0].notifyType, "info");
  assert.ok(items[0].at > 0);
  assert.ok(items[0].id.length > 0);
});

test("同文案视为同一条：只刷新时间，不重复排队", () => {
  pushExtensionNotification("bg-task: cleaned 2 stale task files");
  const first = getExtensionNotifications()[0];
  pushExtensionNotification("bg-task: cleaned 2 stale task files");
  const items = getExtensionNotifications();
  assert.equal(items.length, 1);
  assert.notEqual(items[0].id, first.id);
  assert.ok(items[0].at >= first.at);
});

test("技能已有 chip 时，「X loaded: …」不再弹；没 chip 时照常弹", () => {
  pushExtensionNotification("Ponytail loaded: full");
  assert.equal(getExtensionNotifications().length, 1);

  setAnnouncedSkills(["ponytail"]);
  assert.equal(getExtensionNotifications().length, 0, "chip 出现后已在抽屉里的那条要撤掉");

  pushExtensionNotification("Ponytail loaded: full");
  assert.equal(getExtensionNotifications().length, 0, "重复的通知不该再进抽屉");

  pushExtensionNotification("mcp: loaded 3 servers");
  assert.equal(getExtensionNotifications().length, 1, "不同技能名不能被连带吞掉");
});

test("空白消息直接丢弃", () => {
  pushExtensionNotification("   ");
  assert.equal(getExtensionNotifications().length, 0);
});

test("最多留 6 条，最早的被挤掉", () => {
  for (let i = 0; i < 9; i += 1) pushExtensionNotification(`task ${i}`);
  const items = getExtensionNotifications();
  assert.equal(items.length, 6);
  assert.equal(items[0].message, "task 3");
  assert.equal(items[5].message, "task 8");
});

test("dismiss 只删指定的一条，未知 id 不改变快照引用", () => {
  pushExtensionNotification("a");
  pushExtensionNotification("b");
  const target = getExtensionNotifications()[0];
  dismissExtensionNotification(target.id);
  assert.deepEqual(
    getExtensionNotifications().map((item) => item.message),
    ["b"],
  );

  const snapshot = getExtensionNotifications();
  dismissExtensionNotification("no-such-id");
  // useSyncExternalStore 要求快照引用稳定，否则会无限重渲染。
  assert.equal(getExtensionNotifications(), snapshot);
});

test("订阅者收到变更通知，退订后不再收到", () => {
  let hits = 0;
  const unsubscribe = subscribeExtensionNotifications(() => {
    hits += 1;
  });
  pushExtensionNotification("a");
  assert.equal(hits, 1);
  dismissExtensionNotification(getExtensionNotifications()[0].id);
  assert.equal(hits, 2);
  unsubscribe();
  pushExtensionNotification("b");
  assert.equal(hits, 2);
});
