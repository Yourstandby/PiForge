/**
 * 「多久之前」的唯一一份实现。
 *
 * 单独成文件只为一件事：**客户端也要用**。它原来长在 lib/collab/session-health.ts 里，
 * 那个模块读 node:fs（锁文件、心跳文件），被客户端组件 import 会把整个 fs 拖进浏览器包。
 * 把纯格式化拆出来，服务端与面板两边用同一个数，不会一处说「3 分钟前」另一处说「180 秒前」。
 */

/** 3 分钟 / 12 秒 / 2 小时 —— 只给量级，不报毫秒。 */
export function formatAge(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "时间未知";
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return seconds + " 秒前";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return minutes + " 分钟前";
  const hours = Math.round(minutes / 60);
  if (hours < 48) return hours + " 小时前";
  return Math.round(hours / 24) + " 天前";
}
