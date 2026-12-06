import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendFeedback,
  consumePendingFeedback,
  pendingFeedback,
  readFeedbackLedger,
  recordReviewRound,
  renderFeedback,
  reviewRounds,
  MAX_PENDING_FEEDBACK,
} from "./feedback-ledger.ts";

function workspace(): string {
  return mkdtempSync(join(tmpdir(), "pi-feedback-"));
}

test("没有账本时读出空账本，而不是抛错", () => {
  const dir = workspace();
  try {
    const ledger = readFeedbackLedger(dir, "t1");
    assert.deepEqual(ledger.notes, []);
    assert.equal(ledger.reviewRounds, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("追加、去重、消费后不再返回", () => {
  const dir = workspace();
  try {
    appendFeedback(dir, "t1", { source: "human", text: "把启动命令写进 README" });
    appendFeedback(dir, "t1", { source: "human", text: "把启动命令写进 README" });
    appendFeedback(dir, "t1", { source: "critic", text: "缺少错误处理" });
    const pending = pendingFeedback(dir, "t1");
    assert.equal(pending.length, 2, "同一来源的同一句话只留一条");

    consumePendingFeedback(dir, "t1");
    assert.equal(pendingFeedback(dir, "t1").length, 0);

    // 消费后再追加新的，仍然能读到（消费不等于禁用账本）
    appendFeedback(dir, "t1", { source: "human", text: "还有一处没改" });
    assert.equal(pendingFeedback(dir, "t1").length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("只喂最近几条，旧的不能无限堆进上下文", () => {
  const dir = workspace();
  try {
    for (let index = 0; index < MAX_PENDING_FEEDBACK + 2; index += 1) {
      appendFeedback(dir, "t1", { source: "human", text: "意见 " + index });
    }
    const pending = pendingFeedback(dir, "t1");
    assert.equal(pending.length, MAX_PENDING_FEEDBACK);
    assert.match(pending[pending.length - 1].text, /意见 4/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("评审轮次跨读写累计（重开 loop 不能白拿两轮）", () => {
  const dir = workspace();
  try {
    assert.equal(recordReviewRound(dir, "t1"), 1);
    assert.equal(recordReviewRound(dir, "t1"), 2);
    assert.equal(reviewRounds(dir, "t1"), 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("账本损坏时按空账本处理，不卡住整个 loop", () => {
  const dir = workspace();
  try {
    mkdirSync(join(dir, ".pi", "tasks", "t1"), { recursive: true });
    writeFileSync(join(dir, ".pi", "tasks", "t1", "feedback.json"), "{not json", "utf8");
    assert.deepEqual(readFeedbackLedger(dir, "t1").notes, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("非法 taskId 不落到文件系统", () => {
  const dir = workspace();
  try {
    appendFeedback(dir, "../escape", { source: "human", text: "x" });
    assert.deepEqual(readFeedbackLedger(dir, "../escape").notes, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("渲染时标出来源，并重申判据不可改", () => {
  const lines = renderFeedback([
    { source: "human", text: "补 README", at: 0, consumed: false },
    { source: "critic", text: "缺分支", at: 0, consumed: false },
  ]).join("\n");
  assert.match(lines, /人已经明确要求/);
  assert.match(lines, /评审打回/);
  assert.match(lines, /不改变验收命令/);
});
