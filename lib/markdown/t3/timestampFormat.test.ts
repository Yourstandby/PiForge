import assert from "node:assert/strict";
import { test } from "node:test";

import { formatChatTimestampTooltip, formatDayAwareTimestamp } from "./timestampFormat.ts";

/** 2026-03-05 14:30 本地时间。 */
const NOW = new Date(2026, 2, 5, 16, 0, 0).getTime();
const at = (day: number, hour: number, minute: number, year = 2026) =>
  new Date(year, 2, day, hour, minute, 0).toISOString();

test("今天只给时间", () => {
  assert.equal(formatDayAwareTimestamp(at(5, 9, 5), { locale: "zh", now: NOW }), "09:05");
});

test("昨天在时间前加「昨天」", () => {
  assert.equal(formatDayAwareTimestamp(at(4, 23, 59), { locale: "zh", now: NOW }), "昨天 23:59");
  assert.equal(
    formatDayAwareTimestamp(at(4, 23, 59), { locale: "en", now: NOW }),
    "yesterday at 11:59 PM",
  );
});

test("更早给日期 + 时间，同一年不带年份", () => {
  const label = formatDayAwareTimestamp(at(1, 8, 0), { locale: "zh", now: NOW });
  assert.match(label, /^3\/1 08:00$/);
  assert.equal(label.includes("2026"), false);
});

test("跨年才带年份", () => {
  const label = formatDayAwareTimestamp(at(28, 8, 0, 2025), { locale: "zh", now: NOW });
  assert.match(label, /2025/);
});

test("未来时刻（时钟漂移）退化成纯时间，不出现「昨天」", () => {
  assert.equal(formatDayAwareTimestamp(at(6, 9, 0), { locale: "zh", now: NOW }), "09:00");
});

test("空值与非法值返回空串", () => {
  assert.equal(formatDayAwareTimestamp(undefined), "");
  assert.equal(formatDayAwareTimestamp(Number.NaN), "");
  assert.equal(formatDayAwareTimestamp("not-a-date"), "");
  assert.equal(formatChatTimestampTooltip(null), "");
});

test("tooltip 给完整时间，含年份", () => {
  const tooltip = formatChatTimestampTooltip(at(4, 23, 59), { locale: "zh" });
  assert.match(tooltip, /2026/);
  assert.match(tooltip, /23:59/);
});
