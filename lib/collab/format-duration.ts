/**
 * 时长的唯一口径。
 *
 * 为什么要有这份：同一个界面上曾经并存三套时长写法 —— 状态条写 `3m12s`、
 * 心跳写 `5 分钟前`、回合段头写 `1.4 s`。三套写法各有一个取整规则，
 * 于是「同一件事」在三处显示成三个不同的数，读者会以为数据不一致。
 * 更糟的是它们各自 toFixed / round，边界（9999ms、59.999s）落在哪一档全凭各自实现。
 *
 * 所以：**任何要给人看的时长都走这里**，别再在组件里就地拼字符串。
 *  - formatDuration：经过/耗时（秒表、工具耗时、段头）。
 *  - formatAgo：距今多久（心跳、锁龄）—— 措辞不同，取整与前者同一套档位。
 *  - monotonicNow：推进时钟。系统时间被 NTP 或用户调整时 Date.now() 会回头，
 *    而「已经跑了多久」永远不该回头，所以优先用 performance.now（单调）。
 *
 * 本文件不许 import 任何 node:* —— 客户端组件也要用（同样的理由见 format-age.ts）。
 */

/** 唯一时长口径：<10s 一位小数；<60s 整数秒；<1h m+s；更长 h+m。 */
export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 10_000) {
    /* 截断而非四舍五入：9999ms 必须还是 9.9s，否则「还没到 10 秒」会印成 10.0s。 */
    return (Math.floor(ms / 100) / 10).toFixed(1) + "s";
  }
  if (ms < 60_000) return Math.floor(ms / 1000) + "s";
  if (ms < 3_600_000) {
    const m = Math.floor(ms / 60_000);
    const s = Math.floor((ms % 60_000) / 1000);
    return m + "m" + String(s).padStart(2, "0") + "s";
  }
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  return h + "h" + String(m).padStart(2, "0") + "m";
}

/** 「多久以前」：<60s 用秒，<1h 用分，<48h 用小时，更长用天。 */
export function formatAgo(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 60_000) return Math.floor(ms / 1000) + " 秒前";
  if (ms < 3_600_000) return Math.floor(ms / 60_000) + " 分钟前";
  if (ms < 172_800_000) return Math.floor(ms / 3_600_000) + " 小时前";
  return Math.floor(ms / 86_400_000) + " 天前";
}

/** 单调时钟：优先 performance.now，退化到 Date.now（测试可注入）。 */
export function monotonicNow(): number {
  return typeof performance !== "undefined" && performance.now ? performance.now() : Date.now();
}
