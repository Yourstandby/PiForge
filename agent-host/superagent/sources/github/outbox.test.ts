/**
 * 回写与发话：幂等、保序、会话没了就丢弃、源关了等一会儿。
 * 全部假发送函数，不发真请求。
 */
import test from "node:test";
import assert from "node:assert/strict";
import type { OutboundMessage } from "../../../../packages/superagent-core/src/core/index.ts";
import { SuperagentStore } from "../../store.ts";
import { Effects } from "../../effects.ts";
import { EffectOutbox, type SendResult } from "../../outbox.ts";
import { createGitHubChannel } from "./channel.ts";
import type { FetchLike } from "./poll.ts";

const AT = "2026-01-01T00:00:00.000Z";

function message(id: string, ticketId: string, text = "收到"): OutboundMessage {
  return { id, ticketId, kind: "acknowledgement", text, channel: { source: "github", thread: "acme/app#1", address: { kind: "issue", repo: "acme/app", number: "1" } } };
}

function rig(sendResults: SendResult[] = ["sent"]) {
  const store = new SuperagentStore(":memory:");
  const effects = new Effects(store, { now: () => 1000 });
  const sent: string[] = [];
  let index = 0;
  const outbox = new EffectOutbox(store, effects, {
    send: async (msg) => {
      const result = sendResults[Math.min(index, sendResults.length - 1)] ?? "sent";
      index += 1;
      if (result === "sent") sent.push(msg.id);
      return result;
    },
  });
  return { store, effects, outbox, sent };
}

test("幂等：同一个 id 入队两次只发一条，正文保留第一次", async () => {
  const r = rig();
  r.outbox.send(message("m1", "tk1", "第一条"));
  r.outbox.send(message("m1", "tk1", "第二条"));
  assert.equal(r.store.receipts.get("m1")!.message.text, "第一条");
  await r.effects.drain();
  assert.deepEqual(r.sent, ["m1"]);
  assert.equal(r.outbox.status("m1"), "sent");
  r.store.close();
});

test("保序：同一个工单的两条按入队顺序发出（ordered 一次只跑一条）", async () => {
  const r = rig(["sent", "sent"]);
  r.outbox.send(message("a1", "tk1", "收到"));
  r.outbox.send(message("a2", "tk1", "结果"));
  await r.effects.drain();
  assert.deepEqual(r.sent, ["a1", "a2"]);
  r.store.close();
});

test("会话没了 → dropped 并留原因，不再重试", async () => {
  const r = rig(["gone"]);
  r.outbox.send(message("m1", "tk1"));
  await r.effects.drain();
  assert.equal(r.outbox.status("m1"), "dropped");
  assert.equal(r.store.receipts.get("m1")!.reason, "channelGone");
  assert.equal(r.effects.pending("reply"), false, "不许留在队列里重试");
  r.store.close();
});

test("源暂时发不出去 → 计入等待，不算失败，下次再来", async () => {
  const r = rig(["waiting", "sent"]);
  r.outbox.send(message("m1", "tk1"));
  await r.effects.drain();
  assert.equal(r.outbox.status("m1"), "pending");
  const row = r.store.db.prepare("SELECT attempts, due FROM effect WHERE key = 'm1'").get() as { attempts: number; due: number };
  assert.equal(row.attempts, 0, "waiting 不算失败");
  assert.equal(row.due, 1000 + 5000, "默认 5 秒后再来");

  // 时间前进，重试成功
  const later = new Effects(r.store, { now: () => 1000 + 5000 });
  new EffectOutbox(r.store, later, { send: async () => "sent" });
  await later.drain();
  assert.equal(r.outbox.status("m1"), "sent");
  r.store.close();
});

test("撤回：还没发出去就撤回，回执记 dropped 且队列清空", async () => {
  const r = rig();
  r.outbox.send(message("m1", "tk1"));
  r.outbox.withdraw("m1");
  assert.equal(r.outbox.status("m1"), "dropped");
  await r.effects.drain();
  assert.deepEqual(r.sent, [], "撤回的不许发出去");
  r.store.close();
});

test("GitHub 回写：404/410/403 → gone；5xx 抛错交给退避", async () => {
  const seen: { url: string; method?: string; body?: string }[] = [];
  const make = (status: number): FetchLike => async (url, init) => {
    seen.push({ url, method: init?.method, body: init?.body });
    return { status, headers: { get: () => null }, json: async () => ({}) };
  };
  const send = createGitHubChannel({ fetch: make(201), token: "t", baseUrl: "https://api.test" });
  assert.equal(await send(message("m1", "tk1", "你好")), "sent");
  assert.match(seen[0]!.url, /repos\/acme\/app\/issues\/1\/comments/);
  assert.equal(seen[0]!.method, "POST");
  assert.match(String(seen[0]!.body), /你好/);

  assert.equal(await createGitHubChannel({ fetch: make(404), baseUrl: "https://api.test" })(message("m2", "tk1")), "gone");
  await assert.rejects(() => createGitHubChannel({ fetch: make(500), baseUrl: "https://api.test" })(message("m3", "tk1")), /500/);
});
