"use client";

/**
 * 设置里的 loop 实验开关（`loopEnabled`，默认关）。
 *
 * 一次进程只读一次 /api/desktop-settings，三个读点（标签栏按钮、协作面板迭代条、
 * 人审按钮）共用同一份结果。读不到就当关：隐藏功能不该自己冒出来。
 * 设置页切开关后靠同一个事件立刻通知已挂载的读点，不用刷新页面。
 */
import { useEffect, useState } from "react";

const EVENT = "piforge:loop-enabled";
let cached: boolean | null = null;
let inflight: Promise<boolean> | null = null;

function load(): Promise<boolean> {
  if (cached !== null) return Promise.resolve(cached);
  inflight ??= fetch("/api/desktop-settings", { cache: "no-store" })
    .then((res) => (res.ok ? res.json() : null))
    .then((data: { loopEnabled?: boolean } | null) => (cached = data?.loopEnabled === true))
    .catch(() => false);
  return inflight;
}

/** 设置页用：改完立刻让已经挂载的读点跟上。 */
export function setLoopEnabledCache(next: boolean): void {
  cached = next;
  window.dispatchEvent(new Event(EVENT));
}

export function useLoopEnabled(): boolean {
  const [enabled, setEnabled] = useState(cached === true);
  useEffect(() => {
    let alive = true;
    const sync = () => {
      void load().then((value) => {
        if (alive) setEnabled(value);
      });
    };
    sync();
    window.addEventListener(EVENT, sync);
    return () => {
      alive = false;
      window.removeEventListener(EVENT, sync);
    };
  }, []);
  return enabled;
}
