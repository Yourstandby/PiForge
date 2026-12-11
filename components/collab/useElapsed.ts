import { useEffect, useState } from "react";
import { monotonicNow } from "@/lib/collab/format-duration";

/**
 * 一个只属于「运行中」这一行的秒表。
 *
 * 为什么不在 buildView 里算：把 now 塞进派生层，每秒推进就等于每秒重算整张图。
 * 耗时是叶子需求，就地持有定时器最省；跑完的那一行不会挂定时器。
 *
 * 时钟源为什么是 monotonicNow 而不是 Date.now：Date.now 会被 NTP 校时和用户改表拨动，
 * 往回拨时「已跑 12s」会变成「已跑 3s」，读者会以为任务在倒退。performance.now 单调递增。
 *
 * 120ms 一拍（原来 1s）：段头/工具行的时长精度到 0.1s，1s 一拍会让「1.4s」卡在 1.0s 上；
 * 但盲 setState 会变成每秒 8 次无意义重渲染，所以跟上一拍比，值没变就不 setState。
 *
 * 注意原点：startedAt 传进来的是墙钟毫秒（CollabStream 传 item.at = 工具 startedAt），
 * monotonicNow 在浏览器里是 performance.now（页面存活毫秒），两者原点不同。
 * 这一步按计划只换时钟源，原点对齐留到下一步（见交付报告）。
 */
export function useElapsed(startedAt: number | undefined, running: boolean): number | undefined {
  const [elapsed, setElapsed] = useState<number | undefined>(undefined);
  useEffect(() => {
    if (!running || typeof startedAt !== "number") {
      setElapsed(undefined);
      return;
    }
    let last = -1;
    const tick = () => {
      const next = Math.max(0, monotonicNow() - startedAt);
      if (next === last) return;
      last = next;
      setElapsed(next);
    };
    tick();
    const timer = window.setInterval(tick, 120);
    return () => window.clearInterval(timer);
  }, [startedAt, running]);
  return elapsed;
}
