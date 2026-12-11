import test from "node:test";
import assert from "node:assert/strict";
import {
  CREW_STATUS_STATES,
  parseStatusLine,
  parseStatusLog,
  reconcileCrewState,
  statusLineKind,
} from "./crew-status.ts";

const now = Date.parse("2026-01-01T00:00:00Z");

test("认得出七种状态，其余行跳过", () => {
  assert.deepEqual([...CREW_STATUS_STATES], [
    "working",
    "needs-decision",
    "blocked",
    "paused",
    "done",
    "failed",
    "resolved",
  ]);
  assert.equal(parseStatusLine("我在看文件"), null);
  assert.equal(parseStatusLine("working: 改中间件")?.state, "working");
});

test("决策 key 与 paused 期限都解析出来", () => {
  const decision = parseStatusLine("needs-decision: 删不删这一列 [key=drop-col]");
  assert.equal(decision?.key, "drop-col");
  assert.equal(decision?.text, "删不删这一列 [key=drop-col]");

  const paused = parseStatusLine("paused: 等 CI until 2026-01-02T03:04:05Z");
  assert.equal(paused?.until, Date.parse("2026-01-02T03:04:05Z"));
  /* 只有 paused 才认 until：别的状态带着它也不该变成"在等"。 */
  assert.equal(parseStatusLine("working: 等 until 2026-01-02T03:04:05Z")?.until, null);
});

test("截止时间认带时区偏移的写法：只认 Z 会把本地时间整条丢掉", () => {
  const offset = parseStatusLine("paused: 等 CI until 2026-01-02T11:04:05+08:00");
  assert.equal(offset?.until, Date.parse("2026-01-02T11:04:05+08:00"));
  const utc = parseStatusLine("paused: 等 CI until 2026-01-02T03:04:05Z");
  assert.equal(utc?.until, offset?.until, "同一个时刻，两种写法必须解析成同一个值");
});

test("解析整份日志，行号能指回原文", () => {
  const events = parseStatusLog(["working: 开始", "", "done: 好了"].join("\n"));
  assert.equal(events.length, 2);
  assert.equal(events[1]?.line, 3);
});

test("归并：最后一条就是当前态，done 之后又 working 说明它又干起来了", () => {
  const events = parseStatusLog("working: 开始\ndone: 好了\nworking: 又发现问题");
  const current = reconcileCrewState(events, now);
  assert.equal(current.state, "working");
  assert.equal(current.settled, false);
  assert.equal(current.sinceLine, 3);
});

test("归并：没有事件是 unknown，不是 working", () => {
  assert.equal(reconcileCrewState([], now).state, "unknown");
});

test("归并：paused 到期后声明失效，不再算在等", () => {
  const events = parseStatusLog("paused: 等 CI until 2026-01-01T00:00:00Z");
  const still = reconcileCrewState(events, now - 1000);
  assert.equal(still.state, "paused");
  assert.equal(still.expired, false);

  const expired = reconcileCrewState(events, now + 1);
  assert.equal(expired.state, "unknown");
  assert.equal(expired.expired, true);
});

test("状态行落成黑板记录：带 key 的 needs-decision 才算 question", () => {
  assert.equal(statusLineKind(parseStatusLine("needs-decision: 选 A 还是 B [key=ab]")), "question");
  assert.equal(statusLineKind(parseStatusLine("needs-decision: 怎么办")), "note", "没 key 不占人的待办");
  assert.equal(statusLineKind(parseStatusLine("blocked: 缺凭据")), "question");
  assert.equal(statusLineKind(parseStatusLine("done: 好了")), "answer");
  assert.equal(statusLineKind(parseStatusLine("working: 改中间件")), "note");
  assert.equal(statusLineKind(null), "note");
});
