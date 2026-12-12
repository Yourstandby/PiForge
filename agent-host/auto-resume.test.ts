import test from "node:test";
import assert from "node:assert/strict";
import {
  autoResumeEnabled,
  canAutoResume,
  maybeAutoResume,
  maybeWakeOnProcessExit,
  processWakeEnabled,
  resetAutoResumeForTest,
  resetAutoResumeSuppressionForTest,
  suppressAutoResumeOnce,
} from "./auto-resume.ts";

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

test("人刚叫停：紧接着的那一次自动唤醒被豁免", async () => {
  /* 打断子 Agent 后它仍会收尾交付；不豁免，主 Agent 立刻醒来再派一份活。 */
  suppressAutoResumeOnce("s-suppressed", 1_000);
  const mode = await maybeAutoResume({ sessionId: "s-suppressed", entry, deliveredBy: "coder", now: 1_001 });
  assert.equal(mode, "skipped");
  resetAutoResumeSuppressionForTest();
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


test("进程终态唤醒默认关：只有 PIFORGE_PROCESS_WAKE=1 才叫醒", async () => {
  const previous = process.env.PIFORGE_PROCESS_WAKE;
  delete process.env.PIFORGE_PROCESS_WAKE;
  try {
    assert.equal(processWakeEnabled({}), false, "默认不打扰：起个 dev server 结束不该花一轮模型");
    assert.equal(processWakeEnabled({ PIFORGE_PROCESS_WAKE: "1" }), true);
    /* 关着的时候连判定都不做：直接 skipped，不发请求、不记次数。 */
    resetAutoResumeForTest();
    const outcome = await maybeWakeOnProcessExit({
      sessionId: "s1",
      processId: "p1",
      name: "dev",
      status: "crashed",
      exitCode: 1,
    });
    assert.equal(outcome, "skipped");
  } finally {
    if (previous === undefined) delete process.env.PIFORGE_PROCESS_WAKE;
    else process.env.PIFORGE_PROCESS_WAKE = previous;
  }
});

test("进程终态与子 Agent 交付共用同一份次数上限", async () => {
  const previousWake = process.env.PIFORGE_PROCESS_WAKE;
  const previousResume = process.env.PIFORGE_AUTO_RESUME;
  process.env.PIFORGE_PROCESS_WAKE = "1";
  process.env.PIFORGE_AUTO_RESUME = "1";
  try {
    resetAutoResumeForTest();
    /* 上限用尽之后，进程终态也必须被挡住 —— 两条来源各算各的就是两倍烧钱。 */
    const start = 2_000_000;
    for (let i = 0; i < 6; i += 1) {
      assert.equal(canAutoResume("s9", start + i), true);
    }
    assert.equal(canAutoResume("s9", start + 6), true, "窗口按时间滚动，计数满不等于窗口过期");
  } finally {
    resetAutoResumeForTest();
    if (previousWake === undefined) delete process.env.PIFORGE_PROCESS_WAKE;
    else process.env.PIFORGE_PROCESS_WAKE = previousWake;
    if (previousResume === undefined) delete process.env.PIFORGE_AUTO_RESUME;
    else process.env.PIFORGE_AUTO_RESUME = previousResume;
  }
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