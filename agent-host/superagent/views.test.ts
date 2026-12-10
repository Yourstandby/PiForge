/**
 * 面板数据：每个桶都必须能追到一条域事实。
 * 这里不测 React，只测"给的数对不对"。
 */
import test from "node:test";
import assert from "node:assert/strict";
import type { Decision, Ticket } from "../../packages/superagent-core/src/core/index.ts";
import { SuperagentStore } from "./store.ts";
import { Effects } from "./effects.ts";
import { EffectOutbox } from "./outbox.ts";
import { overview, wouldAcceptOf } from "./views.ts";

const AT = "2026-01-01T00:00:00.000Z";

function ticket(overrides: Partial<Ticket> = {}): Ticket {
  return {
    id: "tk1", title: "修登录 500", decisionId: "d1",
    mandate: { strength: "explicit", policyVersion: "p1", basis: { via: "addressed", addressed: "mention" }, actor: { source: "github", id: "u1" }, scope: "s" },
    channels: [], inputs: [], undelivered: [], createdAt: AT, updatedAt: AT,
    origin: { triggerId: "t1", triggerIds: ["t1"] },
    ...overrides,
  } as unknown as Ticket;
}

function decision(overrides: Partial<Decision> = {}): Decision {
  return { id: "d1", evalId: "e1", threadKey: "github:acme/app#1", triggerIds: ["t1"], policyVersion: "p1", at: AT, kind: "accept", reason: [], strength: "explicit", ...overrides } as Decision;
}

test("等人/在干/空闲三类按 stage 分开，问题原文带出来", () => {
  const store = new SuperagentStore(":memory:");
  store.tickets.save(ticket({
    id: "wait", attention: { id: "a1", question: "改成哪种文案？", at: AT } as Ticket["attention"],
    assignments: [{ id: "as1", state: "running", createdAt: AT }] as Ticket["assignments"],
  }));
  store.tickets.save(ticket({
    id: "work", assignments: [{ id: "as2", state: "running", createdAt: AT, report: { state: "progress", summary: "在改", at: AT } }] as Ticket["assignments"],
  }));
  store.tickets.save(ticket({
    id: "idle", assignments: [{ id: "as3", state: "running", createdAt: AT, report: { state: "waiting", summary: "等新消息", at: AT } }] as Ticket["assignments"],
  }));
  store.tickets.save(ticket({ id: "done", ended: { at: AT, by: "executor", outcome: "completed" } }));

  const view = overview(store);
  assert.deepEqual(view.person.map((row) => row.id), ["wait"]);
  assert.equal(view.person[0]!.action, "answer");
  assert.equal(view.person[0]!.question, "改成哪种文案？");
  assert.deepEqual(view.working.map((row) => row.id), ["work"]);
  assert.deepEqual(view.idle.map((row) => row.id), ["idle"]);
  assert.deepEqual(view.counts, { open: 3, ended: 1, decisions: 0 });
  store.close();
});

test("would_accept 只认 observe 记下的那条 audit", () => {
  const observed = decision({ id: "d2", kind: "ignore", audit: { wouldAccept: { title: "改标题", scope: "docs/", rules: ["bug"] }, policyVersion: "p2" } });
  assert.deepEqual(wouldAcceptOf(observed), {
    decisionId: "d2", threadKey: "github:acme/app#1", at: AT, title: "改标题", scope: "docs/", rules: ["bug"], policyVersion: "p2",
  });
  assert.equal(wouldAcceptOf(decision({ kind: "ignore" })), undefined, "普通 ignore 不是候选");
  assert.equal(wouldAcceptOf(decision({ kind: "accept" })), undefined);

  const store = new SuperagentStore(":memory:");
  store.decisions.save(observed);
  store.decisions.save(decision({ id: "d3", kind: "ignore", at: "2025-12-31T00:00:00.000Z" }));
  const view = overview(store);
  assert.equal(view.wouldAccept.length, 1);
  assert.equal(view.wouldAccept[0]!.decisionId, "d2", "最新的在前，且只列 observe 的");
  store.close();
});

test("没发出去的话带原因；连续失败的 effect 进 struggling", async () => {
  const store = new SuperagentStore(":memory:");
  const effects = new Effects(store, { now: () => 1000 });
  const outbox = new EffectOutbox(store, effects, { send: async () => "gone" });
  outbox.send({ id: "m1", ticketId: "tk1", kind: "reply", text: "做完了", channel: { source: "github", thread: "acme/app#1", address: { repo: "acme/app", number: "1" } } });
  await effects.drain();

  let clock = 2000;
  const failing = new Effects(store, { now: () => clock });
  failing.handle("relay", () => { throw new Error("主会话不可达"); }, { retry: [1, 1] });
  failing.enqueue("relay", "r1", {});
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await failing.drain();
    clock += 10; // 退避到期后才会再跑一次，所以要推进时钟
  }

  const view = overview(store, failing);
  assert.equal(view.droppedMessages.length, 1);
  assert.equal(view.droppedMessages[0]!.reason, "channelGone");
  assert.equal(view.droppedMessages[0]!.text, "做完了");
  assert.equal(view.struggling.length, 1);
  assert.equal(view.struggling[0]!.kind, "relay");
  assert.match(view.struggling[0]!.error, /不可达/);
  store.close();
});
