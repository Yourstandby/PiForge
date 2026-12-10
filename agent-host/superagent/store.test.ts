/**
 * P2：持久化 —— store（生成列 + 事务）与 effects（幂等、退避、保序、重启后可续）。
 *
 * 这些断言都是"崩溃后还能说清发生了什么"的最小证据：
 * 事务回滚不留半条记录；重启后队列里的行还在；同一 key 不会变成两行。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Thread, Ticket } from "../../packages/superagent-core/src/core/index.ts";
import { SuperagentStore, SCHEMA_VERSION } from "./store.ts";
import { Effects, Later } from "./effects.ts";

function tempDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "superagent-store-"));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function ticket(overrides: Partial<Ticket> = {}): Ticket {
  return {
    id: "tk1",
    title: "修 flaky test",
    decisionId: "d1",
    mandate: { strength: "explicit", policyVersion: "p1", basis: { via: "addressed", addressed: "mention" }, actor: { source: "github", id: "u1" }, scope: "tests/" },
    channels: [],
    assignments: [],
    inputs: [],
    undelivered: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    origin: { triggerId: "t1", triggerIds: ["t1"] },
    ...overrides,
  } as unknown as Ticket;
}

function thread(overrides: Partial<Thread> = {}): Thread {
  return {
    key: "github:issue:1",
    ref: { source: "github", id: "issue:1" },
    createdAt: "2026-01-01T00:00:00.000Z",
    subscriptions: [],
    correlated: [],
    pending: [],
    meta: {},
    ...overrides,
  } as unknown as Thread;
}

test("Ticket 存取往返，open/active 由生成列算出来", () => {
  const { dir, cleanup } = tempDir();
  const store = new SuperagentStore(join(dir, "superagent.sqlite"));
  try {
    store.atomic(() => {
      store.tickets.save(ticket({ assignments: [{ id: "a1", state: "pending", createdAt: "2026-01-01T00:00:00.000Z" }] as Ticket["assignments"] }));
      store.tickets.save(ticket({ id: "tk2", ended: { at: "2026-01-01T00:00:00.000Z", by: "executor", outcome: "completed" } }));
    });
    assert.deepEqual(store.tickets.get("tk1")!.title, "修 flaky test");
    assert.deepEqual(store.tickets.open().map((item) => item.id), ["tk1"], "ended 的不算 open");
    assert.deepEqual(store.tickets.active().map((item) => item.id), ["tk1"], "有 pending assignment 才算 active");

    store.tickets.save(ticket({ assignments: [{ id: "a1", state: "ended", createdAt: "2026-01-01T00:00:00.000Z" }] as Ticket["assignments"] }));
    assert.deepEqual(store.tickets.active(), [], "assignment 结束且无未投递输入就不是 active");
    assert.equal(store.tickets.open().length, 1, "但它还开着");
  } finally {
    store.close();
    cleanup();
  }
});

test("Thread 的 active 跟着 pending / evaluating 走", () => {
  const store = new SuperagentStore(":memory:");
  store.threads.save(thread());
  assert.deepEqual(store.threads.active(), []);
  store.threads.save(thread({ pending: ["t1"] }));
  assert.equal(store.threads.active().length, 1);
  store.threads.save(thread({ pending: [], evaluating: { id: "e1" } as unknown as Thread["evaluating"] }));
  assert.equal(store.threads.active().length, 1, "Eval 在跑也算 active");
  store.threads.save(thread({ pending: [] }));
  assert.deepEqual(store.threads.active(), []);
  store.close();
});

test("事务回滚不留半条记录", () => {
  const store = new SuperagentStore(":memory:");
  assert.throws(() => store.atomic(() => {
    store.tickets.save(ticket());
    throw new Error("命令失败");
  }), /命令失败/);
  assert.equal(store.tickets.get("tk1"), undefined, "回滚后读不到");
  store.atomic(() => store.tickets.save(ticket()));
  assert.ok(store.tickets.get("tk1"), "提交后才读得到");
  store.close();
});

test("schema 版本比代码新就拒绝启动", () => {
  const { dir, cleanup } = tempDir();
  const path = join(dir, "superagent.sqlite");
  const first = new SuperagentStore(path);
  assert.equal(
    (first.db.prepare("SELECT value FROM meta WHERE key = 'schema'").get() as { value: string }).value,
    String(SCHEMA_VERSION),
  );
  first.db.prepare("UPDATE meta SET value = ? WHERE key = 'schema'").run(String(SCHEMA_VERSION + 1));
  first.close();
  assert.throws(() => new SuperagentStore(path), /拒绝启动/);
  cleanup();
});

test("effects：同一 key 只一行，payload 取最新，顺序不变", async () => {
  const store = new SuperagentStore(":memory:");
  const effects = new Effects(store, { now: () => 1000 });
  const ran: string[] = [];
  effects.handle("launch", (payload) => { ran.push((payload as { id: string }).id); });
  effects.enqueue("launch", "a1", { id: "first" });
  effects.enqueue("launch", "a2", { id: "a2" });
  effects.enqueue("launch", "a1", { id: "second" });
  assert.equal((store.db.prepare("SELECT COUNT(*) AS n FROM effect").get() as { n: number }).n, 2);
  await effects.drain();
  assert.deepEqual(ran, ["second", "a2"], "a1 保持原来的位置，内容是最新那次");
  assert.equal(effects.pending(), false);
  store.close();
});

test("effects：ordered 的 kind 被失败的那行挡住", async () => {
  const store = new SuperagentStore(":memory:");
  let now = 1000;
  const effects = new Effects(store, { now: () => now });
  const ran: string[] = [];
  let failFirst = true;
  effects.handle("relay", (payload) => {
    const id = (payload as { id: string }).id;
    if (id === "r1" && failFirst) { failFirst = false; throw new Error("主会话不可达"); }
    ran.push(id);
  }, { ordered: true });
  effects.enqueue("relay", "r1", { id: "r1" });
  effects.enqueue("relay", "r2", { id: "r2" });

  await effects.drain();
  assert.deepEqual(ran, [], "第一行失败时后面的不许插队");
  const failed = store.db.prepare("SELECT attempts, error, due FROM effect WHERE key = 'r1'").get() as { attempts: number; error: string; due: number };
  assert.equal(failed.attempts, 1);
  assert.match(failed.error, /不可达/);
  assert.equal(failed.due, 1000 + 2000, "默认退避从 2 秒起");

  now = failed.due;
  await effects.drain();
  assert.deepEqual(ran, ["r1", "r2"]);
  store.close();
});

test("effects：Later 不计失败，只把 due 推后", async () => {
  const store = new SuperagentStore(":memory:");
  let now = 1000;
  const effects = new Effects(store, { now: () => now });
  const ran: string[] = [];
  let defer = true;
  effects.handle("launch", (payload) => {
    if (defer) { defer = false; throw new Later(); }
    ran.push((payload as { id: string }).id);
  });
  effects.enqueue("launch", "a1", { id: "a1" });
  await effects.drain();
  const row = store.db.prepare("SELECT attempts, due FROM effect WHERE key = 'a1'").get() as { attempts: number; due: number };
  assert.equal(row.attempts, 0, "Later 不算失败");
  assert.equal(row.due, 1000 + 2000);
  now = row.due;
  await effects.drain();
  assert.deepEqual(ran, ["a1"]);
  store.close();
});

test("effects：重启后行还在，新实例接着跑（kill -9 场景）", async () => {
  const { dir, cleanup } = tempDir();
  const path = join(dir, "superagent.sqlite");
  const first = new SuperagentStore(path);
  new Effects(first, { now: () => 1000 }).enqueue("launch", "a1", { ticketId: "tk1" });
  first.close();

  const second = new SuperagentStore(path);
  const effects = new Effects(second, { now: () => 2000 });
  const ran: string[] = [];
  effects.handle("launch", (payload) => { ran.push((payload as { ticketId: string }).ticketId); });
  assert.equal(effects.pending("launch"), true, "重启后队列还在");
  await effects.drain();
  assert.deepEqual(ran, ["tk1"]);
  assert.equal(effects.pending("launch"), false);
  second.close();
  cleanup();
});
