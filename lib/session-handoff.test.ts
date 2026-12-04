import test from "node:test";
import assert from "node:assert/strict";
import {
  buildHandoffRecord,
  buildHandoffTranscript,
  handoffFileName,
  newHandoffSessionId,
  renderHandoffSessionJsonl,
  type HandoffTurn,
} from "./session-handoff.ts";

function at<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) throw new Error("索引越界：" + index);
  return item;
}

test("buildHandoffTranscript: 默认保留最近 20 段，起点落在 user 上", () => {
  const turns: HandoffTurn[] = [];
  for (let i = 0; i < 25; i += 1) {
    turns.push({ role: "user", text: "q" + i });
    turns.push({ role: "assistant", text: "a" + i });
  }
  const result = buildHandoffTranscript(turns);
  assert.equal(result.droppedTurns, 5);
  assert.equal(at(result.turns, 0).role, "user");
  assert.equal(at(result.turns, 0).text, "q5");
  assert.equal(result.turns.length, 40);
});

test("buildHandoffTranscript: 单条过长会截断，工具摘要也截断", () => {
  const result = buildHandoffTranscript(
    [{ role: "assistant", text: "x".repeat(9000), tools: ["bash " + "y".repeat(500)] }],
    { maxTurnChars: 500, toolSummaryChars: 40 },
  );
  const turn = at(result.turns, 0);
  assert.equal(turn.text.length <= 520, true);
  assert.ok(turn.text.endsWith("…(已截断)"));
  assert.equal(at(turn.tools ?? [], 0).length <= 60, true);
});

test("buildHandoffTranscript: 空轮次被丢掉，全空时返回空转录", () => {
  const result = buildHandoffTranscript([
    { role: "user", text: "   " },
    { role: "assistant", text: "" },
  ]);
  assert.deepEqual(result, { turns: [], droppedTurns: 0, chars: 0 });
});

test("renderHandoffSessionJsonl: 首行是 v3 header，消息靠 parentId 串起来", () => {
  const jsonl = renderHandoffSessionJsonl({
    sessionId: "rpi-1",
    cwd: "D:/p",
    transcript: {
      turns: [
        { role: "user", text: "你好" },
        { role: "assistant", text: "在", tools: ["bash"] },
      ],
      droppedTurns: 0,
      chars: 5,
    },
    timestamp: new Date("2026-01-02T03:04:05.000Z"),
  });
  const lines = jsonl
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const header = at(lines, 0);
  const first = at(lines, 1);
  const second = at(lines, 2);
  assert.equal(header.type, "session");
  assert.equal(header.version, 3);
  assert.equal(header.id, "rpi-1");
  assert.equal(header.cwd, "D:/p");
  assert.equal(first.type, "message");
  assert.equal(first.parentId, null);
  assert.equal((first.message as { role: string }).role, "user");
  assert.equal(second.parentId, first.id);
  assert.match(String((second.message as { content: string }).content), /使用过的工具/);
});

test("命名与 id：pi 用裸 uuid，rpi 带 rpi- 前缀；文件名符合 <ts>_<id>.jsonl", () => {
  assert.match(newHandoffSessionId("rpi"), /^rpi-[0-9a-f-]{36}$/);
  assert.match(newHandoffSessionId("pi"), /^[0-9a-f-]{36}$/);
  assert.equal(
    handoffFileName("abc", new Date("2026-01-02T03:04:05.000Z")),
    "2026-01-02T03-04-05-000Z_abc.jsonl",
  );
});

test("buildHandoffRecord: 带上源/目标与裁剪统计", () => {
  const record = buildHandoffRecord({
    fromSessionId: "old",
    fromPath: "/a.jsonl",
    toRuntime: "rpi",
    toSessionId: "rpi-1",
    toPath: "/b.jsonl",
    transcript: { turns: [{ role: "user", text: "hi" }], droppedTurns: 2, chars: 2 },
    timestamp: new Date("2026-01-02T03:04:05.000Z"),
  });
  assert.equal(record.fromSessionId, "old");
  assert.equal(record.toRuntime, "rpi");
  assert.equal(record.turns, 1);
  assert.equal(record.droppedTurns, 2);
  assert.equal(record.at, "2026-01-02T03:04:05.000Z");
});
