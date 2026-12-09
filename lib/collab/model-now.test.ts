import test from "node:test";
import assert from "node:assert/strict";
import type { SubagentView } from "@contract/domains/subagents";
import { buildView } from "./model.ts";

/**
 * 「now 不进流水派生」的守卫。
 *
 * 以前 buildView 用 now 给运行中的工具调用算耗时，于是整个视图依赖 now：
 * 面板每秒推进一次时钟，agents/stream/caps/gate 全都要重算一遍，消费 view 的
 * 子树也全部重渲染。运行中那一行的时长改由渲染层自己的秒表补（useElapsed），
 * 派生层因此不该再看 now。
 */

const SUB: SubagentView = {
  id: "a1",
  name: "Coder",
  task: "改文件",
  parentSessionId: "s1",
  status: "running",
  startedAt: 1_000,
  endedAt: null,
  durationMs: 0,
  output: "",
  toolCalls: [{ id: "c1", name: "bash", status: "running", startedAt: 1_500, endedAt: null }],
};

test("运行中的工具调用不带 durationMs：它不再随 now 变", () => {
  const view = buildView({ now: 9_999, sessionId: "s1", board: [], fleet: [], subagents: [SUB] });
  const tool = view.stream.find((item) => item.kind === "tool");
  assert.ok(tool, "应该有工具行");
  assert.equal(tool!.durationMs, undefined, "运行中不给耗时，交给渲染层秒表");
});

test("同一份数据不同 now：流水与分组完全一致（now 不再影响派生结果）", () => {
  const early = buildView({ now: 5_000, sessionId: "s1", board: [], fleet: [], subagents: [SUB] });
  const late = buildView({ now: 900_000, sessionId: "s1", board: [], fleet: [], subagents: [SUB] });
  assert.deepEqual(early.stream, late.stream);
  assert.deepEqual(early.groups, late.groups);
});

test("跑完的调用照旧有定值耗时：定值不该被这次改动波及", () => {
  const view = buildView({
    now: 9_999,
    sessionId: "s1",
    board: [],
    fleet: [],
    subagents: [{ ...SUB, toolCalls: [{ id: "c1", name: "bash", status: "ok", startedAt: 1_500, endedAt: 2_000 }] }],
  });
  const tool = view.stream.find((item) => item.kind === "tool");
  assert.equal(tool!.durationMs, 500);
});
