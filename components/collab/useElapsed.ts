import { useEffect, useState } from "react";

/**
 * 一个只属于「运行中」这一行的秒表。
 *
 * 为什么不在 buildView 里算：把 now 塞进派生层，每秒推进就等于每秒重算整张图。
 * 耗时是叶子需求，就地持有定时器最省；跑完的那一行不会挂定时器。
 */
export function useElapsed(startedAt: number | undefined, running: boolean): number | undefined {
  const [elapsed, setElapsed] = useState<number | undefined>(undefined);
  useEffect(() => {
    if (!running || typeof startedAt !== "number") {
      setElapsed(undefined);
      return;
    }
    const tick = () => setElapsed(Math.max(0, Date.now() - startedAt));
    tick();
    const timer = window.setInterval(tick, 1_000);
    return () => window.clearInterval(timer);
  }, [startedAt, running]);
  return elapsed;
}
