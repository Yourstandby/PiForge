/**
 * 卡片模型：顺序、上限、空态、色调。UI 只画这个模型，不许自己排序或改文案。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { cardOf } from "./card.ts";
import type { Overview } from "./views.ts";

function overview(overrides: Partial<Overview> = {}): Overview {
  return {
    person: [], working: [], idle: [], wouldAccept: [], droppedMessages: [], struggling: [],
    counts: { open: 0, ended: 0, decisions: 0 },
    ...overrides,
  };
}

const row = (id: string, title = id, extra: Record<string, unknown> = {}) => ({ id, title, updatedAt: "2026-01-01T00:00:00.000Z", ...extra });

test("非空段按顺序出现，空段隐藏", () => {
  const card = cardOf(overview({
    person: [row("t1", "等回答", { action: "answer", question: "改成哪种文案？" }) as never],
    working: [row("t2") as never],
  }));
  assert.deepEqual(card.sections.map((section) => section.kind), ["attention", "working"]);
  assert.equal(card.sections[0]!.title, "等人");
  assert.equal(card.sections[0]!.rows[0]!.meta, "等回答");
  assert.equal(card.sections[0]!.rows[0]!.question, "改成哪种文案？");
});

test("每段上限 5 条，超出的给 more；卡片高度因此可预测", () => {
  const card = cardOf(overview({
    working: Array.from({ length: 8 }, (_, index) => row(`t${index}`)) as never,
  }));
  assert.equal(card.sections[0]!.rows.length, 5);
  assert.equal(card.sections[0]!.more, 3);
});

test("observe 下「它会接什么」即使空也要出现；auto 下空了就隐藏", () => {
  const observe = cardOf(overview(), { mode: "observe" });
  const section = observe.sections.find((item) => item.kind === "wouldAccept")!;
  assert.equal(section.empty, "还没看到值得接的单");

  const auto = cardOf(overview(), { mode: "auto" });
  assert.equal(auto.sections.find((item) => item.kind === "wouldAccept"), undefined);
});

test("色调：有卡住/等人 → attention；只干活 → busy；都空 → ok；暂停 → off", () => {
  assert.equal(cardOf(overview()).status.tone, "ok");
  assert.equal(cardOf(overview({ working: [row("t1") as never] })).status.tone, "busy");
  assert.equal(cardOf(overview({ person: [row("t1") as never] })).status.tone, "attention");
  assert.equal(cardOf(overview({ struggling: [{ kind: "reply", key: "m1", attempts: 3, error: "不可达" }] })).status.tone, "attention");
  const paused = cardOf(overview(), { paused: true });
  assert.equal(paused.status.tone, "off");
  assert.equal(paused.actions[0]!.id, "resume");
});

test("卡住段带 alarming 与原因；没发出去的话带原因文案", () => {
  const card = cardOf(overview({
    struggling: [{ kind: "reply", key: "m1", attempts: 4, error: "GitHub 502" }],
    droppedMessages: [{ id: "o1", ticketId: "tk1", reason: "channelGone", text: "做完了" }],
  }));
  const problems = card.sections.find((section) => section.kind === "problems")!;
  assert.equal(problems.alarming, true);
  assert.match(problems.rows[0]!.title, /reply · GitHub 502/);
  assert.equal(problems.rows[0]!.meta, "失败 4 次");

  const dropped = card.sections.find((section) => section.kind === "dropped")!;
  assert.equal(dropped.rows[0]!.meta, "会话已不存在");
  assert.equal(dropped.rows[0]!.action?.ref, "tk1");
});
