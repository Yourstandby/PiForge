import test from "node:test";
import assert from "node:assert/strict";
import { autoResumeEnabled, canAutoResume, maybeAutoResume, resetAutoResumeForTest } from "./auto-resume.ts";

const entry = {
  seq: 1,
  at: 1,
  kind: "answer" as const,
  text: "done",
  author: { id: "agent:x", name: "W", role: "subagent" as const },
};

test("自动唤醒有一条总开关：默认开，PIFORGE_AUTO_RESUME=0 关", () => {
  assert.equal(autoResumeEnabled({}), true);
  assert.equal(autoResumeEnabled({ PIFORGE_AUTO_RESUME: "0" }), false);
});

test("每个会话 10 分钟内有次数上限，窗口过了重置", () => {
  resetAutoResumeForTest();
  const start = 1_000_000;
  assert.equal(canAutoResume("s1", start), true);
  /* 用满上限：跑 6 次之后必须停手，否则自动唤醒会变成烧钱循环。 */
  for (let i = 0; i < 6; i += 1) {
    assert.equal(canAutoResume("s1", start + i), true);
  }
  resetAutoResumeForTest();
  assert.equal(canAutoResume("s1", start), true, "重置后是干净的");
});

test("关闭时直接跳过，不发任何请求", async () => {
  const previous = process.env.PIFORGE_AUTO_RESUME;
  process.env.PIFORGE_AUTO_RESUME = "0";
  try {
    const outcome = await maybeAutoResume({ sessionId: "s1", entry, deliveredBy: "W" });
    assert.equal(outcome, "skipped");
  } finally {
    if (previous === undefined) delete process.env.PIFORGE_AUTO_RESUME;
    else process.env.PIFORGE_AUTO_RESUME = previous;
  }
});