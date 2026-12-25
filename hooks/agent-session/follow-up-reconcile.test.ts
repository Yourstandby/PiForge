import test from "node:test";
import assert from "node:assert/strict";
import { reconcileFollowUpQueue } from "./follow-up-reconcile.ts";
import type { AgentMessage, UserMessage } from "../../lib/types.ts";
import type { FollowUpQueueSnapshot } from "../../lib/follow-up-queue.ts";

const snap = (items: Array<{ id: string; message: string; clientMessageId?: string }>): FollowUpQueueSnapshot => ({
  revision: 1,
  items: items.map((item) => ({ ...item, attachmentCount: 0, createdAt: 1 })),
});

const user = (id: string, content: string, deliveryState?: UserMessage["deliveryState"]): AgentMessage =>
  ({ role: "user", content, timestamp: 1, clientMessageId: id, ...(deliveryState ? { deliveryState } : {}) }) as UserMessage as AgentMessage;

test("队列快照把 pending 气泡转 queued，不依赖待回显凭据先登记", () => {
  const result = reconcileFollowUpQueue(
    [user("m1", "hi", "pending")] as AgentMessage[],
    snap([{ id: "q1", message: "hi", clientMessageId: "m1" }]),
  );
  assert.equal(result.changed, true);
  assert.deepEqual(result.claimedIds, ["m1"]);
  assert.equal((result.messages[0] as UserMessage).deliveryState, "queued");
});

test("宿主队列确实有这条时，被 abort 竞态误标的 failed 气泡自愈成 queued", () => {
  const result = reconcileFollowUpQueue(
    [user("m1", "hi", "failed")] as AgentMessage[],
    snap([{ id: "q1", message: "hi", clientMessageId: "m1" }]),
  );
  assert.equal(result.changed, true);
  assert.equal((result.messages[0] as UserMessage).deliveryState, "queued");
  assert.equal(result.messages.length, 1);
});

test("重复的 queued 气泡只留第一条", () => {
  const result = reconcileFollowUpQueue(
    [user("m1", "hi", "queued"), user("m1", "hi", "queued")] as AgentMessage[],
    snap([{ id: "q1", message: "hi", clientMessageId: "m1" }]),
  );
  assert.equal(result.messages.length, 1);
  assert.equal(result.changed, true);
});

test("队列项缺气泡则补 queued 气泡，已有 queued 文案跟着队列走，已送达不动", () => {
  const result = reconcileFollowUpQueue(
    [user("m1", "old", "queued"), user("m2", "done")] as AgentMessage[],
    snap([
      { id: "q1", message: "new", clientMessageId: "m1" },
      { id: "q2", message: "fresh", clientMessageId: "m3" },
      { id: "q3", message: "done", clientMessageId: "m2" },
    ]),
  );
  assert.equal(result.messages.length, 3);
  assert.equal((result.messages[0] as UserMessage).content, "new");
  assert.equal((result.messages[1] as UserMessage).deliveryState, undefined);
  assert.equal((result.messages[2] as UserMessage).content, "fresh");
  assert.equal((result.messages[2] as UserMessage).deliveryState, "queued");
});

test("没有 clientMessageId 的队列项用 item.id 作为气泡键", () => {
  const result = reconcileFollowUpQueue(
    [] as AgentMessage[],
    snap([{ id: "q1", message: "from board" }]),
  );
  assert.equal((result.messages[0] as UserMessage).clientMessageId, "q1");
  assert.equal((result.messages[0] as UserMessage).deliveryState, "queued");
});

test("队列里没有了的 queued 气泡（宿主重启丢队列）转 failed，不停留在排队中", () => {
  const result = reconcileFollowUpQueue(
    [user("m1", "lost", "queued")] as AgentMessage[],
    snap([]),
  );
  assert.equal(result.changed, true);
  assert.equal((result.messages[0] as UserMessage).deliveryState, "failed");
});

test("同一快照重复跑结果不变（幂等）", () => {
  const s = snap([{ id: "q1", message: "x", clientMessageId: "m1" }]);
  const first = reconcileFollowUpQueue([user("m1", "x", "pending")] as AgentMessage[], s);
  const second = reconcileFollowUpQueue(first.messages, s);
  assert.equal(second.changed, false);
  assert.deepEqual(second.messages, first.messages);
});
