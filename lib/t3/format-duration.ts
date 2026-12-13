/**
 * T3 的时长格式（`packages/shared/src/orchestrationTiming.ts` 原样）。
 *
 * 和 PiForge 自己那份（`"2.4 s"` / `"328 ms"`）不一样：T3 是 `328ms`、`2.4s`、`56s`、
 * `2m 56s`、`1h 5m 3s` —— 没有空格，超过一分钟按 h/m/s 拼段。
 * 工具行、分组标题、"Worked for …" 都读它，换一份就会在同一屏出现两种时长写法。
 */
export function formatDuration(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs < 0) return "0ms";
  if (durationMs < 1_000) return `${Math.max(1, Math.round(durationMs))}ms`;
  if (durationMs < 10_000) return `${Math.round(durationMs / 100) / 10}s`;
  const totalSeconds = Math.round(durationMs / 1_000);
  // 先四舍五入再判单位，否则 59.5 秒会写成 "60s"。
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  if (seconds > 0 || minutes > 0) parts.push(`${seconds}s`);
  return parts.join(" ");
}
