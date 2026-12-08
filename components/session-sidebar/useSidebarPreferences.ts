"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { defaultSidebarPreferences, mergePreferencePatch, parseSidebarPreferences, type SidebarPreferences } from "./projects";

const STORAGE_KEY = "pi-sidebar-projects-v1";
/** 展开一次会连写若干次、拖拽排序每帧一次：落盘必须去抖。 */
const WRITE_DEBOUNCE_MS = 100;

type Updater = SidebarPreferences | ((previous: SidebarPreferences) => SidebarPreferences);

function readPreferences(): SidebarPreferences {
  try {
    if (typeof localStorage === "undefined") return defaultSidebarPreferences;
    return parseSidebarPreferences(localStorage.getItem(STORAGE_KEY));
  } catch {
    return defaultSidebarPreferences;
  }
}

/**
 * 侧栏显示偏好。
 *
 * 两个必须遵守的约束：
 * 1. 所有窗口共用同一个 partition，`pi-sidebar-projects-v1` 是同一份数据；
 *    所以写回只允许「本窗口真正改动的字段」（见 mergePreferencePatch），
 *    并监听 `storage` 把别的窗口的改动拉回来。整份快照覆盖写会让
 *    「从侧栏移除」被旧窗口的一次展开抹掉——项目自己冒回来的经典路径。
 * 2. 首屏必须先用默认值渲染，再在 effect 里读盘（否则 SSR/水合不一致）。
 */
export function useSidebarPreferences() {
  const [preferences, setPreferences] = useState(defaultSidebarPreferences);
  /** 同步指针：同一个 tick 里连调两次 update 时，后一次必须看到前一次的结果。 */
  const currentRef = useRef<SidebarPreferences>(defaultSidebarPreferences);
  const loadedRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingRef = useRef<SidebarPreferences | null>(null);

  const apply = useCallback((next: SidebarPreferences) => {
    currentRef.current = next;
    setPreferences(next);
  }, []);

  useEffect(() => {
    loadedRef.current = true;
    apply(readPreferences());
    const onStorage = (event: StorageEvent) => {
      // key === null 表示别的窗口执行了 localStorage.clear()。
      if (event.key !== null && event.key !== STORAGE_KEY) return;
      apply(readPreferences());
    };
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener("storage", onStorage);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = null;
    };
  }, [apply]);

  const update = useCallback((updater: Updater) => {
    const previous = currentRef.current;
    const next = typeof updater === "function" ? updater(previous) : updater;
    if (next === previous) return;
    // 还没读完盘时的改动只留在内存里：此时写回会用默认值覆盖掉整份磁盘偏好。
    if (!loadedRef.current) {
      apply(next);
      return;
    }
    const merged = mergePreferencePatch(readPreferences(), previous, next);
    apply(merged);
    if (merged === previous) return;
    pendingRef.current = merged;
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      const value = pendingRef.current;
      pendingRef.current = null;
      if (!value) return;
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(value));
      } catch {
        // Presentation preferences must never block a session action.
      }
    }, WRITE_DEBOUNCE_MS);
  }, [apply]);

  return [preferences, update] as const;
}
