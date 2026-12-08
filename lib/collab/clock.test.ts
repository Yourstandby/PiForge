import test from "node:test";
import assert from "node:assert/strict";
import { needsClock } from "./clock.ts";

/**
 * 秒表条件的守卫。
 *
 * 这一条写窄了的症状不是报错，是**界面冻住**：now 不再变，同一份视图一直复用，
 * 状态条时长与右栏进度停在最后一帧。人看到的是「跑任务的时候 UI 不渲染」。
 */

const idle = { agentRunning: false, subagents: [], fleet: [] };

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
