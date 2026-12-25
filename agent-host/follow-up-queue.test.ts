import assert from "node:assert/strict";
import test from "node:test";
import { FollowUpQueue } from "./follow-up-queue.ts";

test("queued follow-ups keep stable ids and can be reordered as the real send order", () => {
  const queue = new FollowUpQueue();

  queue.enqueue({ id: "a", message: "A", createdAt: 1 });
  queue.enqueue({ id: "b", message: "B", createdAt: 2 });
  queue.enqueue({ id: "c", message: "C", createdAt: 3 });

  const reordered = queue.reorder(["c", "a", "b"], 3);

  assert.deepEqual(reordered.items.map((item) => item.id), ["c", "a", "b"]);
  assert.equal(queue.shift()?.item.message, "C");
  assert.equal(queue.shift()?.item.message, "A");
  assert.equal(queue.shift()?.item.message, "B");
});

test("removing a queued follow-up drops exactly that item and rejects stale revisions", () => {
  const queue = new FollowUpQueue();
  queue.enqueue({ id: "a", message: "A", createdAt: 1 });
  queue.enqueue({ id: "b", message: "B", createdAt: 2 });

  assert.throws(() => queue.remove("a", 1), /queue changed/i);
  const remaining = queue.remove("a", 2);

  assert.deepEqual(remaining.items.map((item) => item.id), ["b"]);
  assert.equal(remaining.revision, 3);
  assert.equal(queue.shift()?.item.message, "B");
  assert.throws(() => queue.remove("missing", queue.snapshot().revision), /not found/i);
});

test("快照带上 clientMessageId：前端才能把排队中的乐观气泡精确撤掉", () => {
  const queue = new FollowUpQueue();
  queue.enqueue({ id: "a", message: "A", createdAt: 1, clientMessageId: "cm-1" });
  queue.enqueue({ id: "b", message: "B", createdAt: 2 });

  const [first, second] = queue.snapshot().items;
  assert.equal(first?.clientMessageId, "cm-1");
  assert.ok(second && !("clientMessageId" in second), "没有 id 的项不该冒出 undefined 字段");
});

test("a stale reorder cannot overwrite a newer queue and queued images survive dispatch", () => {
  const queue = new FollowUpQueue();
  queue.enqueue({
    id: "image",
    message: "look",
    images: [{ type: "image", data: "base64", mimeType: "image/png" }],
    createdAt: 1,
  });
  queue.enqueue({ id: "text", message: "then this", createdAt: 2 });

  assert.throws(
    () => queue.reorder(["text", "image"], 1),
    /queue changed/i,
  );
  assert.deepEqual(queue.snapshot().items.map((item) => item.id), ["image", "text"]);
  assert.deepEqual(queue.shift()?.item.images, [
    { type: "image", data: "base64", mimeType: "image/png" },
  ]);
});

test("宿主重启后新队列的 revision 大于旧实例，旧快照不会被前端误拒", () => {
  const oldQueue = new FollowUpQueue();
  oldQueue.enqueue({ id: "old", message: "old", createdAt: 1 });
  const fresh = new FollowUpQueue(Date.now());
  assert.ok(fresh.snapshot().revision > oldQueue.snapshot().revision);
  assert.throws(() => fresh.remove("x", 0), /queue changed/i);
});
