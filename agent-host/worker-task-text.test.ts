import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_FAILURE_TAIL_CHARS,
  MAX_REMEMBERED_FAILURES,
  buildWorkerTaskText,
  type FailureNote,
} from "./worker-task-text.ts";

function note(attempt: number, tail: string, fingerprint = `fp-${attempt}`): FailureNote {
  return { attempt, fingerprint, outputTail: tail };
}

test("首次派活：带硬约束，不带任何重派措辞", () => {
  const text = buildWorkerTaskText({
    brief: "改 lib/render/foo.ts 的渲染逻辑",
    taskId: "a",
    attempt: 1,
    retryMode: null,
    verifyCommands: ["npx tsc --noEmit"],
  });
  assert.match(text, /改 lib\/render\/foo\.ts/);
  assert.match(text, /不许修改这些命令/, "防降低标准的硬约束必须在");
  assert.match(text, /npx tsc --noEmit/);
  assert.doesNotMatch(text, /续跑说明/);
  assert.doesNotMatch(text, /接管说明/);
});

test("续跑：说清是同一任务的第几轮，并把失败原文原样带过去", () => {
  const text = buildWorkerTaskText({
    brief: "改 lib/render/foo.ts",
    taskId: "a",
    attempt: 2,
    retryMode: "continue",
    failures: [note(1, "✖ 用例A\n  AssertionError: expected 1 got 2\n    at foo.test.ts:12:5")],
  });
  assert.match(text, /第 2 轮/);
  assert.match(text, /不要重做已经改好的部分/);
  // 原文必须原样出现：摘要会丢掉最关键的期望值那一行
  assert.match(text, /expected 1 got 2/);
  assert.match(text, /foo\.test\.ts:12:5/);
  assert.match(text, /第 1 次失败（指纹 fp-1）/);
  assert.doesNotMatch(text, /接管说明/);
});

test("换脑：措辞必须不同——不许复用上一轮的结论", () => {
  const text = buildWorkerTaskText({
    brief: "改 lib/render/foo.ts",
    taskId: "a",
    attempt: 3,
    retryMode: "fresh-session",
    wipBranch: "wip/a/attempt-3",
    failures: [note(1, "✖ 用例A"), note(2, "✖ 用例A")],
  });
  assert.match(text, /接管说明/);
  assert.match(text, /第 3 次尝试/);
  assert.match(text, /不要相信它们的结论/);
  assert.match(text, /wip\/a\/attempt-3/);
  assert.match(text, /只为取证/);
  assert.doesNotMatch(text, /续跑说明/);
});

test("失败原文只留最近几次，且尾部截断", () => {
  const failures: FailureNote[] = [];
  for (let i = 1; i <= 5; i += 1) failures.push(note(i, `第${i}次输出`));
  const text = buildWorkerTaskText({
    brief: "x",
    taskId: "a",
    attempt: 6,
    retryMode: "continue",
    failures,
    maxTailChars: 20,
  });
  assert.equal(MAX_REMEMBERED_FAILURES, 3);
  assert.doesNotMatch(text, /第1次输出/);
  assert.doesNotMatch(text, /第2次输出/);
  assert.match(text, /第5次输出/);

  const long = buildWorkerTaskText({
    brief: "x",
    taskId: "a",
    attempt: 2,
    retryMode: "continue",
    failures: [note(1, "A".repeat(5000) + "TAILMARK")],
    maxTailChars: 100,
  });
  assert.match(long, /前面省略/);
  assert.match(long, /TAILMARK/);
  assert.equal(MAX_FAILURE_TAIL_CHARS, 3000);
});

test("一次输出都没有时说清楚，不留空白", () => {
  const text = buildWorkerTaskText({
    brief: "x",
    taskId: "a",
    attempt: 2,
    retryMode: "continue",
    failures: [note(1, "")],
  });
  assert.match(text, /一次输出都没有/);
});

test("拆出来的子任务会说明来历，并禁止再往下拆", () => {
  const text = buildWorkerTaskText({
    brief: "x",
    taskId: "a1",
    attempt: 1,
    retryMode: null,
    splitFrom: "a",
  });
  assert.match(text, /从更大的任务 a 拆出来/);
  assert.match(text, /不要自己再往下拆/);
});
