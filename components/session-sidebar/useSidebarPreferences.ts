"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  applySidebarPreferencePatch,
  defaultSidebarPreferences,
  diffSidebarPreferences,
  parseSidebarPreferences,
  sanitizeSidebarPreferences,
  sameSidebarPreferences,
  type SidebarPreferences,
} from "../../lib/sidebar-preferences.ts";
import { newSidebarPreferencesOrigin, notifySidebarPreferencesChanged, onSidebarPreferencesChanged } from "../../lib/sidebar-projects-api.ts";

/**
 * 侧栏显示偏好。
 *
 * 真源是磁盘上的 `<agentDir>/sidebar-preferences.json`（GET/PUT /api/sidebar-projects），
 * localStorage 只做两件事：首屏同步渲染的缓存、老版本的一次性迁移来源。
 *
 * 以前整份偏好只写 localStorage，两条必丢的路径：
 *   1. dev 版窗口加载 `http://127.0.0.1:<port>`，端口变了 origin 就变，localStorage 全空；
 *   2. 多窗口共用一份 key，另一个窗口整份覆盖写会把刚加的项目抹掉。
 * 两者在用户眼里都是「加完项目看不到 / 重启就没了」。
 *
 * 写盘只送「本窗口真正改动的字段」+ 这些字段的同步基线（base），服务端据此把
 * 改动拆成新增/删除再合到磁盘最新值上：两个窗口同时各加一个项目都不会丢。
 */
const STORAGE_KEY = "pi-sidebar-projects-v1";
/** 展开一次会连写若干次、拖拽排序每帧一次：落盘必须去抖。 */
const WRITE_DEBOUNCE_MS = 120;
/** 别的窗口刚写过：合并多个通知，只拉一次。 */
const PULL_DEBOUNCE_MS = 200;
const RETRY_DELAY_MS = 2000;
const MAX_RETRIES = 3;

type Updater = SidebarPreferences | ((previous: SidebarPreferences) => SidebarPreferences);

function readCache(): SidebarPreferences {
  try {
    if (typeof localStorage === "undefined") return defaultSidebarPreferences;
    return parseSidebarPreferences(localStorage.getItem(STORAGE_KEY));
  } catch {
    return defaultSidebarPreferences;
  }
}

let cachedSnapshot: string | null = null;

function writeCache(preferences: SidebarPreferences) {
  try {
    const value = JSON.stringify(preferences);
    // 每次 flush/pull 都写一遍同一个 JSON 是白花序列化 + 无意义的 storage 事件。
    if (value === cachedSnapshot) return;
    cachedSnapshot = value;
    localStorage.setItem(STORAGE_KEY, value);
  } catch {
    // Presentation preferences must never block a session action.
  }
}

/** 读服务端；失败返回 null（离线 / host 还没起），调用方退回缓存。 */
async function fetchServer(): Promise<{ preferences: SidebarPreferences; source: string } | null> {
  try {
    const response = await fetch("/api/sidebar-projects", { cache: "no-store" });
    if (!response.ok) return null;
    const data = (await response.json()) as { preferences?: unknown; source?: unknown };
    return {
      preferences: sanitizeSidebarPreferences(data?.preferences),
      source: typeof data?.source === "string" ? data.source : "disk",
    };
  } catch {
    return null;
  }
}

async function putPatch(patch: Partial<SidebarPreferences>, base: Partial<SidebarPreferences>): Promise<SidebarPreferences | null> {
  try {
    const response = await fetch("/api/sidebar-projects", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ patch, base }),
    });
    if (!response.ok) return null;
    const data = (await response.json()) as { preferences?: unknown };
    return sanitizeSidebarPreferences(data?.preferences);
  } catch {
    return null;
  }
}

export function useSidebarPreferences() {
  const [preferences, setPreferences] = useState(defaultSidebarPreferences);
  const currentRef = useRef(defaultSidebarPreferences);
  /** 已经写进磁盘的快照：flush 时用它算「本窗口真正改动的字段」。 */
  const syncedRef = useRef(defaultSidebarPreferences);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pullTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inFlightRef = useRef(false);
  const againRef = useRef(false);
  const retryRef = useRef(0);
  const mountedRef = useRef(true);
  /** 本窗口的通知来源：收到自己刚发的那条就跳过，省掉一次完全相同的 GET。 */
  const originRef = useRef<string>("");
  if (!originRef.current) originRef.current = newSidebarPreferencesOrigin();

  const apply = useCallback((next: SidebarPreferences) => {
    currentRef.current = next;
    if (mountedRef.current) setPreferences(next);
  }, []);

  const schedule = useCallback(() => {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      void flushRef.current();
    }, WRITE_DEBOUNCE_MS);
  }, []);

  const flush = useCallback(async () => {
    if (inFlightRef.current) {
      againRef.current = true;
      return;
    }
    const baseline = syncedRef.current;
    const snapshot = currentRef.current;
    const patch = diffSidebarPreferences(baseline, snapshot);
    if (!patch) {
      writeCache(snapshot);
      return;
    }
    // 缓存先落地：即便服务端这一下不可用，本次改动也不会因为关窗而丢。
    writeCache(snapshot);
    const base: Partial<SidebarPreferences> = {};
    for (const key of Object.keys(patch) as (keyof SidebarPreferences)[]) {
      (base as Record<string, unknown>)[key] = baseline[key];
    }
    inFlightRef.current = true;
    const saved = await putPatch(patch, base);
    inFlightRef.current = false;
    if (!mountedRef.current) return;
    if (!saved) {
      if (retryRef.current >= MAX_RETRIES) return;
      retryRef.current += 1;
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        void flushRef.current();
      }, RETRY_DELAY_MS);
      return;
    }
    retryRef.current = 0;
    syncedRef.current = saved;
    // 服务端结果里既有本窗口的 patch，也有别的窗口写进去的字段；PUT 期间本窗口
    // 又改的那部分（pending）要盖在它上面，不能被一次往返吞掉。
    const pending = diffSidebarPreferences(snapshot, currentRef.current);
    const merged = pending ? applySidebarPreferencePatch(saved, pending) : saved;
    if (!sameSidebarPreferences(merged, currentRef.current)) apply(merged);
    writeCache(currentRef.current);
    notifySidebarPreferencesChanged(originRef.current);
    if (againRef.current) {
      againRef.current = false;
      schedule();
    }
  }, [apply, schedule]);
  // schedule 与 flush 互相引用：用 ref 打断声明顺序上的循环。
  const flushRef = useRef(flush);
  flushRef.current = flush;

  const update = useCallback((updater: Updater) => {
    const previous = currentRef.current;
    const next = typeof updater === "function" ? updater(previous) : updater;
    if (next === previous) return;
    apply(next);
    schedule();
  }, [apply, schedule]);

  /** 拉一次服务端，并保住本窗口还没落盘的改动。 */
  const pull = useCallback(async () => {
    const server = await fetchServer();
    if (!server || !mountedRef.current) return;
    const localDelta = diffSidebarPreferences(syncedRef.current, currentRef.current);
    syncedRef.current = server.preferences;
    const merged = localDelta ? applySidebarPreferencePatch(server.preferences, localDelta) : server.preferences;
    if (!sameSidebarPreferences(merged, currentRef.current)) apply(merged);
    writeCache(merged);
    if (localDelta) schedule();
  }, [apply, schedule]);

  const pullRef = useRef(pull);
  pullRef.current = pull;

  useEffect(() => {
    mountedRef.current = true;
    // 首屏先用缓存（同一次 tick 内同步渲染，避免列表从空闪一下），再去和磁盘对齐。
    const cached = readCache();
    apply(cached);
    syncedRef.current = cached;

    void (async () => {
      const server = await fetchServer();
      if (!server || !mountedRef.current) return;
      if (server.source !== "none") {
        const localDelta = diffSidebarPreferences(syncedRef.current, currentRef.current);
        syncedRef.current = server.preferences;
        const merged = localDelta ? applySidebarPreferencePatch(server.preferences, localDelta) : server.preferences;
        apply(merged);
        writeCache(merged);
        if (localDelta) schedule();
        return;
      }
      // 磁盘还没有这份文件：把 localStorage 里的历史项目列表一次性迁移上去。
      const migrated = diffSidebarPreferences(defaultSidebarPreferences, currentRef.current);
      if (!migrated) return;
      const saved = await putPatch(migrated, {});
      if (!saved || !mountedRef.current) return;
      syncedRef.current = saved;
      apply(saved);
      writeCache(saved);
    })();

    /** 别的窗口改了：先把自己的待写改动落盘，再以服务端为准拉回来。 */
    const syncWithOthers = () => {
      if (pullTimerRef.current) clearTimeout(pullTimerRef.current);
      pullTimerRef.current = setTimeout(() => {
        pullTimerRef.current = null;
        void (async () => {
          await flushRef.current();
          await pullRef.current();
        })();
      }, PULL_DEBOUNCE_MS);
    };

    // 跨窗口 / 同窗口（Workbench 的「添加项目」走 lib/sidebar-projects-api.ts）
    // 都从这里收到通知，再拉一次服务端。
    const unsubscribe = onSidebarPreferencesChanged((origin) => {
      if (origin && origin === originRef.current) return;
      syncWithOthers();
    });

    return () => {
      mountedRef.current = false;
      unsubscribe();
      if (timerRef.current) clearTimeout(timerRef.current);
      if (pullTimerRef.current) clearTimeout(pullTimerRef.current);
      timerRef.current = null;
      pullTimerRef.current = null;
    };
  }, [apply, schedule]);

  return [preferences, update] as const;
}
