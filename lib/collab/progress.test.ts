import assert from "node:assert/strict";
import test from "node:test";
import { READ_BUDGET_MS, WAKE_BUDGET_MS, deriveProgress, type ProgressInput } from "./progress.ts";

function input(overrides: Partial<ProgressInput> = {}): ProgressInput {
  return {
    dispatch: "sent",
    anchor: 1,
    agentRunning: false,
    everRan: false,
    taskCount: 0,
    taskDone: 0,
    activeSeats: 0,
    claimedSeats: 0,
    moved: false,
    waitedMs: 1000,
    ...overrides,
  };
}

test("派发后还没醒来：停在 waking，不能因为 agentRunning=false 判成收工", () => {
  const progress = deriveProgress(input());
  assert.equal(progress.phase, "waking");
  assert.equal(progress.stale, false);
});

test("冷启动超预算才算 stale；预算内只是等", () => {
  assert.equal(deriveProgress(input({ waitedMs: WAKE_BUDGET_MS - 1 })).stale, false);
  assert.equal(deriveProgress(input({ waitedMs: WAKE_BUDGET_MS })).stale, true);
});

test("动过之后进入 reading；长时间没有新动作才 stale", () => {
  /* 读板阶段的前提是「有人正在跑」：既没在跑又没别的信号，就是停在上一轮的残影。 */
  const moved = deriveProgress(input({ moved: true, agentRunning: true, waitedMs: 5_000 }));
  assert.equal(moved.phase, "reading");
  assert.equal(moved.stale, false);
  /* 动过、但此刻已经没人跑了 → 收工，不是还在读板（UI 上那行「读板拆解 0s」就是这么挂住的）。 */
  assert.equal(deriveProgress(input({ moved: true, waitedMs: 5_000 })).phase, "settled");
  /* moved=false 但主 Agent 在跑：仍在 reading 档，超预算才算慢。 */
  const slow = deriveProgress(
    input({ moved: false, agentRunning: true, everRan: true, waitedMs: READ_BUDGET_MS }),
  );
  assert.equal(slow.phase, "reading");
  assert.equal(slow.stale, true);
  /* 起来过又不跑了 = 已收工，收工阶段不该被标成卡住。 */
  assert.equal(
    deriveProgress(input({ moved: false, everRan: true, waitedMs: READ_BUDGET_MS })).stale,
    false,
  );
});

test("拆出任务 → decomposed；有席位认领 → working", () => {
  assert.equal(deriveProgress(input({ moved: true, taskCount: 3 })).phase, "decomposed");
  const working = deriveProgress(input({ moved: true, taskCount: 3, claimedSeats: 2 }));
  assert.equal(working.phase, "working");
  assert.equal(working.taskCount, 3);
  assert.equal(working.claimedSeats, 2);
});

test("起来过又回落才算 settled", () => {
  assert.equal(deriveProgress(input({ everRan: true, moved: true })).phase, "settled");
  /* 没起来过就回落 = 还在唤醒，不是收工。 */
  assert.equal(deriveProgress(input({ everRan: false })).phase, "waking");
  /* 从没看见它起来（短轮次 / 面板后挂），但停在 reading 且已经不在跑：同样是收工。 */
  assert.equal(deriveProgress(input({ everRan: false, moved: true, waitedMs: 2_000 })).phase, "settled");
  /* 刚拆完等认领时不能收口：进度条不能在派活的瞬间消失。 */
  assert.equal(deriveProgress(input({ everRan: false, moved: true, taskCount: 2 })).phase, "decomposed");
});

test("阶段单向推进：信号暂时消失也不回退", () => {
  const regressed = deriveProgress(input({ moved: false, taskCount: 0, everRan: true, agentRunning: true }), "working");
  assert.equal(regressed.phase, "working");
});

test("taskDone 不会超过 taskCount；idle 不出阶段文案", () => {
  const progress = deriveProgress(input({ dispatch: "idle", taskCount: 2, taskDone: 5 }));
  assert.equal(progress.phase, "idle");
  assert.equal(progress.taskDone, 2);
});
