import test from "node:test";
import assert from "node:assert/strict";

import {
  PENDING_USER_ECHO_TTL_MS,
  addPendingUserEcho,
  matchPendingUserEcho,
  prunePendingUserEchoes,
  userContentText,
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
  assert.deepEqual(matchPendingUserEcho(queue, { text: "" }), {
    id: null,
    index: -1,
  });
});
