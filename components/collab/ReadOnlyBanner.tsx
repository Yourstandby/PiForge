"use client";

/**
 * 只读横幅：把「按钮为什么点不动」写在点它之前。
 *
 * 后端早就会拒派活、拒合并（会话锁那一层），但拒绝只体现在一次静默失败里 ——
 * 人看到的是「点了没反应」，第一反应是 bug。这条横幅把判据（锁在谁手里、多久前拿的、
 * 哪些源根本没读到）摆在页面顶上，让「不能」变成一句看得见的话。
 */

import type { CollabHealth } from "@/hooks/useCollabHealth";
import { formatAge } from "@/lib/collab/format-age";

/** 置灰按钮的 title：一句话说清原因，和横幅用的是同一个判据。 */
export function readOnlyReason(health: CollabHealth | null): string | undefined {
  if (!health?.readOnly) return undefined;
  const pid = health.holder?.pid ?? 0;
  return "本会话只读：工作区锁在 pid " + pid + " 手里。派活与合并会被 Host 拒绝。";
}

/** `now` 必须由调用方给：组件渲染期间不许读 Date.now（同一次渲染要可重复）。 */
export function ReadOnlyBanner({ health, now }: { health: CollabHealth | null; now: number }) {
  if (!health) return null;
  const absent = health.absent ?? [];
  if (!health.readOnly && absent.length === 0) return null;
  const holder = health.holder;
  return (
    <div
      role="status"
      className={
        "flex flex-wrap items-baseline gap-x-2 gap-y-0.5 px-3 py-1.5 text-[11px] leading-[1.5] " +
        (health.readOnly
          ? "border-b border-[#F5C2BE] bg-[#FEF3F2] text-[#B42318]"
          : "border-b border-[#F3D9A4] bg-[#FFFBF0] text-[#92400E]")
      }
    >
      {health.readOnly ? (
        <>
          <span aria-hidden="true">⛔</span>
          <span className="font-medium">本会话只读</span>
          <span>
            {holder
              ? "工作区锁在 pid " + holder.pid + "（" + formatAge(now - holder.at) + "）手里"
              : "工作区锁在别的进程手里"}
          </span>
          <span className="text-[#912018] opacity-80">派活与合并已置灰</span>
        </>
      ) : null}
      {absent.length > 0 ? (
        <>
          <span aria-hidden="true">{health.readOnly ? "·" : "⚠"}</span>
          <span>缺失的源：{absent.join("、")}</span>
        </>
      ) : null}
    </div>
  );
}
