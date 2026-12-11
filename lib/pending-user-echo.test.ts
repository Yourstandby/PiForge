import test from "node:test";
import assert from "node:assert/strict";

import {
  ECHO_GONE_IDLE_MS,
  ECHO_GONE_RUNNING_MS,
  PENDING_USER_ECHO_TTL_MS,
  addPendingUserEcho,
  isEchoUndelivered,
  matchPendingUserEcho,
  prunePendingUserEchoes,
  undeliveredEchoes,
  userContentText,
  type PendingUserEcho,
} from "./pending-user-echo.ts";

const IMAGE_NOTE =
  "\n\n[Image: original 2798x1800, displayed at 2000x1287. Multiply coordinates by 1.40 to map to original image.]";

test("userContentText joins text blocks and ignores images", () => {
  assert.equal(userContentText("hello"), "hello");
  assert.equal(
    userContentText([
      { type: "text", text: "看看这个界面" },
      { type: "image", data: "AAA" },
    ]),
    "看看这个界面"
  );
  assert.equal(userContentText(undefined), "");
});

test("addPendingUserEcho dedupes by id and keeps the newest send", () => {
  const first = addPendingUserEcho([], { id: "a", message: "hi" }, 1_000);
  const again = addPendingUserEcho(first, { id: "a", message: "hi" }, 2_000);
  assert.equal(again.length, 1);
  assert.equal(again[0].sentAt, 2_000);
});

test("expired echoes are pruned so a stale id cannot be reused", () => {
  const queue = addPendingUserEcho([], { id: "a", message: "hi" }, 1_000);
  assert.equal(
    prunePendingUserEchoes(queue, 1_000 + PENDING_USER_ECHO_TTL_MS + 1).length,
    0
  );
  assert.equal(prunePendingUserEchoes(queue, 1_000 + 1).length, 1);
});

test("id wins over text, so two identical sends never swap ids", () => {
  const queue = [
    ...addPendingUserEcho([], { id: "first", message: "继续" }, 1_000),
    ...addPendingUserEcho([], { id: "second", message: "继续" }, 1_001),
  ];
  assert.deepEqual(matchPendingUserEcho(queue, { id: "second" }), {
    id: "second",
    index: 1,
  });
  // 没有 id 时按文本 + FIFO：先发的先认领。
  assert.deepEqual(matchPendingUserEcho(queue, { text: "继续" }), {
    id: "first",
    index: 0,
  });
});

test("pi's image dimension note does not break text matching", () => {
  const queue = addPendingUserEcho([], { id: "img", message: "看看这个界面" }, 1_000);
  assert.deepEqual(
    matchPendingUserEcho(queue, { text: `看看这个界面${IMAGE_NOTE}` }),
    { id: "img", index: 0 }
  );
});

test("an unrelated message never claims a pending echo", () => {
  const queue = addPendingUserEcho([], { id: "a", message: "hi" }, 1_000);
  assert.deepEqual(matchPendingUserEcho(queue, { text: "别的话" }), {
    id: null,
    index: -1,
  });
  // 队列里没有「无文本」的发送 → 空文本回显谁都不认领。
  assert.deepEqual(matchPendingUserEcho(queue, { text: "" }), {
    id: null,
    index: -1,
  });
});

test("a text-less send (images only) is claimed by FIFO instead of hanging forever", () => {
  const queue = addPendingUserEcho([], { id: "img", message: "" }, 1_000);
  // 纯图片气泡没有文本可比：认领不了就永远等不到回执，界面一直停在「投递中…」。
  assert.deepEqual(matchPendingUserEcho(queue, { text: "" }), { id: "img", index: 0 });
  assert.deepEqual(matchPendingUserEcho(queue, { text: IMAGE_NOTE }), {
    id: "img",
    index: 0,
  });
});

function echo(id: string, sentAt: number, message = "有结果了吗"): PendingUserEcho {
  return { id, message, sentAt };
}

test("空闲时 20s 没回显就判未送达（prompt 的回显本该是毫秒级）", () => {
  const now = 1_000_000;
  assert.equal(
    isEchoUndelivered(echo("a", now - ECHO_GONE_IDLE_MS + 1), { now, running: false }),
    false
  );
  assert.equal(
    isEchoUndelivered(echo("a", now - ECHO_GONE_IDLE_MS), { now, running: false }),
    true
  );
});

test("这一轮还在跑时不抢判：steer 要等 turn 边界，长任务能等 5 分钟", () => {
  const now = 1_000_000;
  // 空闲会让它判死，跑着就不该 —— 这正是「steer 排队等边界」的合法等待窗口。
  assert.equal(
    isEchoUndelivered(echo("a", now - ECHO_GONE_IDLE_MS * 3), { now, running: true }),
    false
  );
  assert.equal(
    isEchoUndelivered(echo("a", now - ECHO_GONE_RUNNING_MS), { now, running: true }),
    true
  );
});

test("undeliveredEchoes 只挑超时的，不误伤还在飞的发送", () => {
  const now = 1_000_000;
  const queue = [echo("stale", now - 60_000), echo("fresh", now - 1_000)];
  assert.deepEqual(
    undeliveredEchoes(queue, { now, running: false }).map((entry) => entry.id),
    ["stale"]
  );
  // 还在跑：同一批里一条都不该被判死（steer 可能在 pi 的队列里等 turn 边界）。
  assert.deepEqual(undeliveredEchoes(queue, { now, running: true }), []);
});

test("阈值可注入：宿主 / 界面共用一套判据，测试能把窗口压到毫秒", () => {
  const now = 1_000_000;
  assert.equal(
    isEchoUndelivered(echo("a", now - 50), { now, running: false, idleMs: 10 }),
    true
  );
  assert.equal(
    isEchoUndelivered(echo("a", now - 50), { now, running: true, runningMs: 100 }),
    false
  );
});
