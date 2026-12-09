import test from "node:test";
import assert from "node:assert/strict";
import { STAGE_STALL_MS, stageOf } from "./stage.ts";

const base = { status: "working" as const, runningTools: 0, streaming: false, quietMs: 0 };

test("阶段由可命名的事实推出：卡住 > 工具 > 出字 > 思考", () => {
  assert.equal(stageOf(base), "thinking", "什么都不发生时就是在等模型");
  assert.equal(stageOf({ ...base, streaming: true }), "writing");
  // 工具跑着时回答还没开始写：工具优先于出字。
  assert.equal(stageOf({ ...base, streaming: true, runningTools: 1 }), "tools");
  // 卡住要压过一切：它需要人动手。
  assert.equal(stageOf({ ...base, runningTools: 2, quietMs: STAGE_STALL_MS }), "stalled");
  assert.equal(stageOf({ ...base, quietMs: STAGE_STALL_MS - 1 }), "thinking");
});