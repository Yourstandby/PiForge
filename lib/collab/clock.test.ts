import test from "node:test";
import assert from "node:assert/strict";
import { ACTIVITY_STALE_MS, activityRunningOf, needsClock } from "./clock.ts";

/**
 * 秒表条件的守卫。
 *
 * 这一条写窄了的症状不是报错，是**界面冻住**：now 不再变，同一份视图一直复用，
 * 状态条时长与右栏进度停在最后一帧。人看到的是「跑任务的时候 UI 不渲染」。
 */

const idle = { agentRunning: false, subagents: [], fleet: [] };

test("主 Agent 在不在跑：会话在集合里不算在跑，agent_end 丢了要靠 updatedAt 判死", () => {
  const now = 1_000_000;
  const live = { sessionId: "s1", sessions: ["s1"], now };

  // 1) 只有 sessions、没有 activity：老 Host 不推 → 未知，绝不能当成在跑。
  assert.equal(activityRunningOf({ ...live, activity: [] }), null);
  assert.equal(activityRunningOf({ ...live, sessions: ["s2"], activity: [] }), false);

  // 2) activity 有内容但这—位没条目 = 真的没在跑（以前这里返回 sessions 命中 → 永真）。
  assert.equal(
    activityRunningOf({
      ...live,
      activity: [{ sessionId: "s2", status: "working", updatedAt: now }],
    }),
    false,
  );

  // 3) 正在跑：working + 刚刚刷新过。
  assert.equal(
    activityRunningOf({ ...live, activity: [{ sessionId: "s1", status: "working", updatedAt: now - 1_000 }] }),
    true,
  );

  // 4) 幽灵 Working：agent_end 那一帧丢了，时间戳不再推进 → 判死。
  assert.equal(
    activityRunningOf({
      ...live,
      activity: [{ sessionId: "s1", status: "working", updatedAt: now - ACTIVITY_STALE_MS - 1 }],
    }),
    false,
  );

  // 5) idle 是明确结论，哪怕刚刷新过。
  assert.equal(
    activityRunningOf({ ...live, activity: [{ sessionId: "s1", status: "idle", updatedAt: now }] }),
    false,
  );
});

test("全空闲：不留定时器", () => {
  assert.equal(needsClock(idle), false);
});

test("主 Agent 在跑：要秒表", () => {
  assert.equal(needsClock({ ...idle, agentRunning: true }), true);
});

test("子 Agent 还在跑（含 thinking）：要秒表 —— 主 Agent 干等它的时候不算 running", () => {
  assert.equal(needsClock({ ...idle, subagents: [{ status: "running" }] }), true);
  assert.equal(needsClock({ ...idle, subagents: [{ status: "thinking" as unknown as "running" }] }), true);
});

test("fleet 起步/收尾那几秒也要：starting / stopping 是活的", () => {
  assert.equal(needsClock({ ...idle, fleet: [{ status: "starting" as never }] }), true);
  assert.equal(needsClock({ ...idle, fleet: [{ status: "stopping" as never }] }), true);
});

test("全都收工：秒表必须停，否则空闲会话每秒重渲染整棵协作树", () => {
  assert.equal(
    needsClock({
      agentRunning: false,
      subagents: [{ status: "completed" }, { status: "failed" }, { status: "cancelled" }],
      fleet: [{ status: "stopped" as never }, { status: "exited" as never }],
    }),
    false,
  );
});
