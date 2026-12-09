import assert from "node:assert/strict";
import test from "node:test";
import {
  EMPTY_COLLAB_UI,
  forgetCollabUi,
  getCollabUi,
  patchCollabUi,
  subscribeCollabUi,
} from "./useCollabUiMemory.ts";

test("没存过的标签返回同一个 EMPTY 引用（useSyncExternalStore 要求快照稳定）", () => {
  assert.equal(getCollabUi("nope"), EMPTY_COLLAB_UI);
  assert.equal(getCollabUi(null), EMPTY_COLLAB_UI);
});

test("按标签隔离：A 的草稿不会串到 B", () => {
  patchCollabUi("tabA", { draft: "写点东西" });
  assert.equal(getCollabUi("tabA").draft, "写点东西");
  assert.equal(getCollabUi("tabB").draft, "");
});

test("值没变不广播：否则订阅方会被渲染期的写入拖进无限重渲", () => {
  let hits = 0;
  const off = subscribeCollabUi(() => {
    hits += 1;
  });
  patchCollabUi("tabA", { draft: "写点东西" });
  assert.equal(hits, 0);
  patchCollabUi("tabA", { filter: "blocked" });
  assert.equal(hits, 1);
  off();
});

test("关掉标签后清干净，且通知订阅方", () => {
  let hits = 0;
  const off = subscribeCollabUi(() => {
    hits += 1;
  });
  forgetCollabUi("tabA");
  assert.equal(hits, 1);
  assert.equal(getCollabUi("tabA").filter, "all");
  /* 再清一次不广播：没有变化就没有事件。 */
  forgetCollabUi("tabA");
  assert.equal(hits, 1);
  off();
});
