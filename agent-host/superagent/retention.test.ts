/**
 * retention：只删没有活物引用的旧记录。
 * 上生产前不跑 prune，trigger/disposition/decision 会把库撑爆（上游明写着不删）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import type { Thread, Ticket, Trigger } from "../../packages/superagent-core/src/core/index.ts";
import { SuperagentStore } from "./store.ts";

const NOW = "2026-03-01T00:00:00.000Z";
const OLD = "2026-01-01T00:00:00.000Z";

function ticket(overrides: Partial<Ticket> = {}): Ticket {
  return {
    id: "tk1", title: "活", decisionId: "d1",
    mandate: { strength: "explicit", policyVersion: "p1", basis: { via: "addressed", addressed: "mention" }, actor: { source: "github", id: "u1" }, scope: "s" },
    channels: [], assignments: [], inputs: [], undelivered: [],
    createdAt: OLD, updatedAt: OLD,
    origin: { triggerId: "t1", triggerIds: ["t1"] },
    ...overrides,
  } as unknown as Ticket;
}

function trigger(id: string, at = OLD): Trigger {
  return { id, source: "github", threads: [{ source: "github", id: "acme/app#1" }], actor: { source: "github", id: "u1" }, human: true, at, text: "x", meta: {} };
}

function thread(overrides: Partial<Thread> = {}): Thread {
  return { key: "github:acme/app#1", ref: { source: "github", id: "acme/app#1" }, createdAt: OLD, lastAt: OLD, subscriptions: [], correlated: [], pending: [], meta: {}, ...overrides } as unknown as Thread;
}

test("老 Trigger：被未结束工单引用的留，没被引用的删（连 disposition 一起）", () => {
  const store = new SuperagentStore(":memory:");
  store.triggers.save(trigger("t1"));           // 活工单的 origin
  store.triggers.save(trigger("t2"));           // 没人引用
  store.triggers.save(trigger("t3", "2026-02-28T00:00:00.000Z")); // 昨天的，还没过期
  store.triggers.saveDisposition("t1", { fanout: ["tk1"], at: OLD });
  store.triggers.saveDisposition("t2", { fanout: [], at: OLD });
  store.tickets.save(ticket({ origin: { triggerId: "t1", triggerIds: ["t1"] } }));
  store.tickets.save(ticket({ id: "tk2" }));    // 引用 t1 但不引用 t2

  const report = store.prune({ days: 30, now: () => NOW });
  assert.equal(report.triggers, 1);
  assert.ok(store.triggers.get("t1"), "被活工单引用的不许删");
  assert.equal(store.triggers.get("t2"), undefined);
  assert.equal(store.triggers.disposition("t2"), undefined, "disposition 跟着走");
  assert.ok(store.triggers.disposition("t1"));
  store.close();
});

test("早已结束的工单被删，并从 Thread 订阅里摘掉", () => {
  const store = new SuperagentStore(":memory:");
  store.triggers.save(trigger("t1"));
  store.tickets.save(ticket({ ended: { at: OLD, by: "executor", outcome: "completed" } }));
  store.threads.save(thread({ subscriptions: ["tk1"], lastAt: "2026-02-28T00:00:00.000Z" }));

  const report = store.prune({ days: 30, now: () => NOW });
  assert.equal(report.tickets, 1);
  assert.equal(store.tickets.get("tk1"), undefined);
  assert.deepEqual(store.threads.get("github:acme/app#1")!.subscriptions, [], "订阅里不能留死 id");
  assert.ok(store.tickets.get("nonexistent") === undefined);
  store.close();
});

test("未结束的工单、以及被工单 follow 的 Thread，都不许删", () => {
  const store = new SuperagentStore(":memory:");
  store.tickets.save(ticket({ follows: [{ thread: "github:acme/app#1", own: true }] }));
  store.threads.save(thread());

  const report = store.prune({ days: 1, now: () => NOW });
  assert.equal(report.tickets, 0);
  assert.equal(report.threads, 0, "工单在 follow 它，就不能当成空线程删掉");
  assert.ok(store.threads.get("github:acme/app#1"));
  store.close();
});

test("空且老的 Thread 被删；还有排队事件的 Thread 保留", () => {
  const store = new SuperagentStore(":memory:");
  store.threads.save(thread({ key: "github:acme/app#9", ref: { source: "github", id: "acme/app#9" } }));
  store.threads.save(thread({ key: "github:acme/app#8", ref: { source: "github", id: "acme/app#8" }, pending: ["t1"] }));

  const report = store.prune({ days: 30, now: () => NOW });
  assert.equal(report.threads, 1);
  assert.equal(store.threads.get("github:acme/app#9"), undefined);
  assert.ok(store.threads.get("github:acme/app#8"), "有排队事件的线程还有用");
  store.close();
});

test("老 Decision 删掉，挂在未结束工单上的留下", () => {
  const store = new SuperagentStore(":memory:");
  store.tickets.save(ticket({ decisionId: "d1" }));
  store.decisions.save({ id: "d1", evalId: "e1", threadKey: "github:acme/app#1", triggerIds: ["t1"], policyVersion: "p1", at: OLD, kind: "accept", reason: [], strength: "explicit", ticketId: "tk1" } as never);
  store.decisions.save({ id: "d2", evalId: "e2", threadKey: "github:acme/app#1", triggerIds: ["t2"], policyVersion: "p1", at: OLD, kind: "ignore", reason: [], strength: "inferred" } as never);

  const report = store.prune({ days: 30, now: () => NOW });
  assert.equal(report.decisions, 1);
  assert.ok(store.decisions.get("d1"));
  assert.equal(store.decisions.get("d2"), undefined);
  store.close();
});
