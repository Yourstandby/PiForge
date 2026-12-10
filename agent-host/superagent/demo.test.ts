import test from "node:test";
import assert from "node:assert/strict";
import { demoOverview, superagentCardFor, stopSuperagent } from "./service.ts";

test("没启用也没开演示：回 { enabled: false }，UI 不渲染", async () => {
  delete process.env.PIFORGE_SUPERAGENT_DEMO;
  await stopSuperagent();
  assert.deepEqual(superagentCardFor(), { enabled: false });
});

test("PIFORGE_SUPERAGENT_DEMO=1：回一张能验收版式的真卡片", async () => {
  process.env.PIFORGE_SUPERAGENT_DEMO = "1";
  try {
    await stopSuperagent();
    const card = superagentCardFor({ mode: "observe" });
    assert.equal("enabled" in card, false);
    const real = card as Exclude<typeof card, { enabled: false }>;
    assert.equal(real.status.tone, "attention", "假数据里有卡住与等人，tone 应当是要人");
    assert.deepEqual(real.sections.map((section) => section.kind), ["attention", "working", "idle", "wouldAccept", "dropped", "problems"]);
    assert.equal(real.sections[0]!.rows[0]!.question?.includes("文案"), true, "问题原文要带出来");
    assert.ok(real.sections[4]!.rows[0]!.meta, "丢弃消息要有原因文案");
  } finally {
    delete process.env.PIFORGE_SUPERAGENT_DEMO;
  }
});

test("demoOverview 自带全部六段，验收时一眼看全", () => {
  const overview = demoOverview();
  assert.equal(overview.person.length, 1);
  assert.equal(overview.struggling.length, 1);
  assert.equal(overview.droppedMessages.length, 1);
});
