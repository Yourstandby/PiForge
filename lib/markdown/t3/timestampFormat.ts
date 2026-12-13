/**
 * 消息时间戳的「按天感知」格式化。
 *
 * 移植自 t3code `apps/web/src/timestampFormat.ts`（MIT License, Copyright (c) 2026 T3 Tools Inc.）
 * 里与消息行相关的三个函数，砍掉了相对时间 / 倒计时 / 周起始日那些需要逐 tick 刷新的部分。
 *
 * 规则与 t3 一致：当天只给时间；昨天给「昨天 + 时间」；更早给日期 + 时间（跨年才带年份）。
 * 纯函数，`now` 可注入 —— 能在 node 里跑单测，不用等系统时间。
 */
export type TimestampLocale = "en" | "zh";

export interface TimestampFormatOptions {
  readonly locale?: TimestampLocale;
  /** 判定「今天 / 昨天」的参照时刻，默认现在。 */
  readonly now?: number;
}

export function parseTimestampDate(value: number | string | undefined | null): Date | null {
  if (value === undefined || value === null) return null;
  const date = typeof value === "number" ? new Date(value) : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

const clockFormatter = (locale: TimestampLocale) =>
  new Intl.DateTimeFormat(locale === "zh" ? "zh-CN" : "en-US", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: locale === "en",
  });

const dateFormatter = (locale: TimestampLocale, withYear: boolean) =>
  new Intl.DateTimeFormat(locale === "zh" ? "zh-CN" : "en-US", {
    month: locale === "zh" ? "numeric" : "short",
    day: "numeric",
    ...(withYear ? { year: "numeric" } : {}),
  });

/** 只比较日历日，不比较时刻 —— 都按本机时区算。 */
function calendarDay(date: Date): { year: number; month: number; day: number; index: number } {
  const year = date.getFullYear();
  const month = date.getMonth();
  const day = date.getDate();
  return { year, month, day, index: Math.floor(new Date(year, month, day).getTime() / 86_400_000) };
}

const YESTERDAY = { zh: "昨天", en: "yesterday" } as const;

export function formatDayAwareTimestamp(
  value: number | string | undefined | null,
  options: TimestampFormatOptions = {},
): string {
  const date = parseTimestampDate(value);
  if (!date) return "";
  const locale = options.locale ?? "zh";
  const clock = clockFormatter(locale).format(date);
  const today = calendarDay(new Date(options.now ?? Date.now()));
  const messageDay = calendarDay(date);
  const dayDiff = today.index - messageDay.index;

  if (dayDiff <= 0) return clock;
  if (dayDiff === 1) {
    return locale === "zh" ? `${YESTERDAY.zh} ${clock}` : `${YESTERDAY.en} at ${clock}`;
  }
  const day = dateFormatter(locale, messageDay.year !== today.year).format(date);
  return `${day} ${clock}`;
}

/** 悬停时给的完整时间（含年份与秒），用户核对「到底是哪天」时不必再猜。 */
export function formatChatTimestampTooltip(
  value: number | string | undefined | null,
  options: TimestampFormatOptions = {},
): string {
  const date = parseTimestampDate(value);
  if (!date) return "";
  const locale = options.locale ?? "zh";
  return new Intl.DateTimeFormat(locale === "zh" ? "zh-CN" : "en-US", {
    year: "numeric",
    month: "long",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: locale === "en",
  }).format(date);
}
