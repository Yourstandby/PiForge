import { strict as assert } from "node:assert";
import { test } from "node:test";
import { formatAgo, formatDuration, monotonicNow } from "./format-duration.ts";
import { formatAge } from "./format-age.ts";

test("formatDuration 四档边界", () => {
  assert.equal(formatDuration(9_999), "9.9s");
  assert.equal(formatDuration(10_000), "10s");
  assert.equal(formatDuration(59_999), "59s");
  assert.equal(formatDuration(60_000), "1m00s");
  assert.equal(formatDuration(3_599_999), "59m59s");
  assert.equal(formatDuration(3_600_000), "1h00m");
  /* 小数值也要截断，不能靠 toFixed 的四舍五入混过去。 */
  assert.equal(formatDuration(1_400), "1.4s");
  assert.equal(formatDuration(300), "0.3s");
});

test("非法输入一律 —", () => {
  assert.equal(formatDuration(null), "—");
  assert.equal(formatDuration(undefined), "—");
  assert.equal(formatDuration(NaN), "—");
  assert.equal(formatDuration(-1), "—");
  assert.equal(formatDuration(Infinity), "—");
  assert.equal(formatAgo(null), "—");
  assert.equal(formatAgo(undefined), "—");
  assert.equal(formatAgo(NaN), "—");
  assert.equal(formatAgo(-5_000), "—");
});

test("formatAgo 四档", () => {
  assert.equal(formatAgo(59_999), "59 秒前");
  assert.equal(formatAgo(60_000), "1 分钟前");
  assert.equal(formatAgo(3_600_000), "1 小时前");
  assert.equal(formatAgo(49 * 3_600_000), "2 天前");
});

/** 把 formatDuration 的输出还原成秒，用来看序列有没有退档。 */
function toSeconds(text: string): number {
  const short = /^(\d+\.\d)s$/.exec(text);
  if (short) return Number(short[1]);
  const plain = /^(\d+)s$/.exec(text);
  if (plain) return Number(plain[1]);
  const minutes = /^(\d+)m(\d{2})s$/.exec(text);
  if (minutes) return Number(minutes[1]) * 60 + Number(minutes[2]);
  const hours = /^(\d+)h(\d{2})m$/.exec(text);
  if (hours) return Number(hours[1]) * 3600 + Number(hours[2]) * 60;
  throw new Error("无法解析的时长写法：" + text);
}

test("formatDuration 单调不减：档位只上升，不会出现 s 后又回到 m 的错位", () => {
  const inputs = [0, 300, 1_400, 9_000, 9_999, 10_000, 59_999, 60_000, 61_000, 3_599_999, 3_600_000, 7_200_000];
  const outputs = inputs.map(formatDuration);
  assert.deepEqual(outputs, [
    "0.0s",
    "0.3s",
    "1.4s",
    "9.0s",
    "9.9s",
    "10s",
    "59s",
    "1m00s",
    "1m01s",
    "59m59s",
    "1h00m",
    "2h00m",
  ]);
  for (let i = 1; i < outputs.length; i += 1) {
    const prev = toSeconds(outputs[i - 1] as string);
    const next = toSeconds(outputs[i] as string);
    assert.ok(next >= prev, `第 ${i} 项退档了：${outputs[i - 1]} -> ${outputs[i]}`);
  }
});

test("monotonicNow 优先 performance.now", () => {
  const saved = Object.getOwnPropertyDescriptor(globalThis, "performance");
  try {
    Object.defineProperty(globalThis, "performance", {
      value: { now: () => 4_321 },
      configurable: true,
      writable: true,
    });
    assert.equal(monotonicNow(), 4_321);
    Object.defineProperty(globalThis, "performance", { value: undefined, configurable: true, writable: true });
    /* 退化到 Date.now：数量级必须是墙钟毫秒（> 1e12），不是页面存活毫秒。 */
    assert.ok(monotonicNow() > 1e12, "退化路径应该是 Date.now");
  } finally {
    if (saved) Object.defineProperty(globalThis, "performance", saved);
    else delete (globalThis as { performance?: unknown }).performance;
  }
});

test("formatAge 与 formatAgo 同口径", () => {
  assert.equal(formatAge(12_000), formatAgo(12_000));
  assert.equal(formatAge(180_000), formatAgo(180_000));
  assert.equal(formatAge(7_200_000), formatAgo(7_200_000));
  assert.equal(formatAge(12_000), "12 秒前");
  assert.equal(formatAge(180_000), "3 分钟前");
  assert.equal(formatAge(7_200_000), "2 小时前");
});
