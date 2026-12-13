import test from "node:test";
import assert from "node:assert/strict";

import { formatDuration } from "./format-duration.ts";

/** 对齐 T3：无空格、超一分钟拼 h/m/s。写错的话同一屏会出现两种时长写法。 */
test("T3 的时长格式", () => {
  assert.equal(formatDuration(0), "1ms");
  assert.equal(formatDuration(328), "328ms");
  assert.equal(formatDuration(2_400), "2.4s");
  assert.equal(formatDuration(33_000), "33s");
  assert.equal(formatDuration(176_000), "2m 56s");
  assert.equal(formatDuration(3_600_000), "1h", "整小时且秒数为 0 时不追加 0s");
  assert.equal(formatDuration(3_903_000), "1h 5m 3s");
  // 59.5 秒四舍五入成 60 秒，不能写成 "60s" —— T3 会进位成 "1m 0s"。
  assert.equal(formatDuration(59_500), "1m 0s");
  assert.equal(formatDuration(-5), "0ms");
  assert.equal(formatDuration(Number.NaN), "0ms");
});
