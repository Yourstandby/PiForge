import assert from "node:assert/strict";
import test from "node:test";
import type { BoardEntry } from "../../contract/domains/board.ts";
import { INBOUND_SEAT, MAX_FLOW_HOPS, inboundTags, nextSeat, seatAutorouteEnabled, seatHandoffTask } from "./seat-flow.ts";
import { TEAM_SEATS } from "./team.ts";

const ON = { PIFORGE_SEAT_AUTOROUTE: "1" };

function entry(over: Partial<BoardEntry> = {}): BoardEntry {
  return {
    seq: 1,
    author: { id: "human", name: "我", role: "" },
    kind: "note",
    text: "做完了",
    refs: [],
    ...over,
  } as BoardEntry;
}

test("inbound 标签表和席位表必须对得上", () => {
  for (const seat of TEAM_SEATS) {
    assert.equal(INBOUND_SEAT[seat.inbound], seat.id, seat.id + " 的 inbound 没接上");
  }
});

test("默认开启（人的工作流是 A 干完交给 B），PIFORGE_SEAT_AUTOROUTE=0/false/off 才关", () => {
  assert.equal(seatAutorouteEnabled({}), true);
  assert.equal(nextSeat({ entry: entry({ refs: ["impl"] }), env: {} }), "qa");
  for (const off of ["0", "false", "off", "OFF"]) {
    assert.equal(seatAutorouteEnabled({ PIFORGE_SEAT_AUTOROUTE: off }), false, off);
    assert.equal(nextSeat({ entry: entry({ refs: ["impl"] }), env: { PIFORGE_SEAT_AUTOROUTE: off } }), null, off);
  }
  assert.equal(seatAutorouteEnabled({ PIFORGE_SEAT_AUTOROUTE: "1" }), true);
  assert.equal(nextSeat({ entry: entry({ refs: ["impl"] }), env: ON }), "qa");
});

test("只认 refs 里的裸词，正文提到 impl 不算", () => {
  assert.deepEqual(inboundTags(entry({ text: "这个 impl 有问题", refs: [] })), []);
  assert.equal(nextSeat({ entry: entry({ text: "这个 impl 有问题" }), env: ON }), null);
  assert.deepEqual(inboundTags(entry({ refs: ["inbound:gate", "files:a.ts"] })), ["gate"]);
});

test("席位自己的产出不再触发流转（防套娃）", () => {
  const fromSeat = entry({
    author: { id: "seat:qa", name: "QA", role: "subagent" },
    refs: ["impl", "seat:qa"],
  });
  assert.equal(nextSeat({ entry: fromSeat, env: ON }), null);
  /* 作者带 seat:qa 但标签指向别的席位时同样不接：席位不是下一层的派活人。 */
  assert.equal(nextSeat({ entry: entry({ author: { id: "seat:coder", name: "Coder", role: "subagent" }, refs: ["impl"] }), env: ON }), null);
});

test("同时声明两个交接标签＝描述链路，不猜方向", () => {
  assert.equal(nextSeat({ entry: entry({ refs: ["impl", "gate"] }), env: ON }), null);
});

test("跳数到顶就停", () => {
  const e = entry({ refs: ["impl"] });
  assert.equal(nextSeat({ entry: e, hops: MAX_FLOW_HOPS - 1, env: ON }), "qa");
  assert.equal(nextSeat({ entry: e, hops: MAX_FLOW_HOPS, env: ON }), null);
});

test("artifact/claim/grant 不参与流转", () => {
  for (const kind of ["artifact", "claim", "grant"] as const) {
    assert.equal(nextSeat({ entry: entry({ kind, refs: ["impl"] }), env: ON }), null);
  }
});

test("交接任务书带上来源与摘要，好让下一棒知道自己在接什么", () => {
  const task = seatHandoffTask(entry({ summary: "登录页改完", text: "改了 3 个文件", refs: ["impl"] }), "qa");
  assert.match(task, /接 我 的impl/);
  assert.match(task, /登录页改完/);
  assert.match(task, /改了 3 个文件/);
});
