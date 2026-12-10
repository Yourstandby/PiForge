/**
 * 「多久之前」的唯一一份实现。
 *
 * 单独成文件只为一件事：**客户端也要用**。它原来长在 lib/collab/session-health.ts 里，
 * 那个模块读 node:fs（锁文件、心跳文件），被客户端组件 import 会把整个 fs 拖进浏览器包。
 * 把纯格式化拆出来，服务端与面板两边用同一个数，不会一处说「3 分钟前」另一处说「180 秒前」。
 *
 * 取整档位现在只有一份（lib/collab/format-duration.ts 的 formatAgo），本文件只剩转调 ——
 * 保留 formatAge 这个名字是因为调用方（session-health / ReadOnlyBanner / CapabilityPanel）
 * 都在用它，改名换不来任何收益。
 */
import { formatAgo } from "./format-duration.ts";

/** 3 分钟 / 12 秒 / 2 小时 —— 只给量级，不报毫秒。取整档位统一在 format-duration.ts。 */
export function formatAge(ms: number | null | undefined): string {
  /* 非法输入保留「时间未知」：这句话是给「读不到心跳」这种缺失态用的，
     不是时长，不能降级成一个「—」（session-health.test.ts 钉着这一点）。 */
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return "时间未知";
  return formatAgo(ms);
}
