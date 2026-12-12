/**
 * 渲染进程写「侧栏项目列表」的唯一入口（服务端 `/api/sidebar-projects` 是真源）。
 *
 * 侧栏自己那套写盘逻辑在 useSidebarPreferences 里（它还要维护同步基线、去抖、
 * 跨窗口合并）。这里只给「不进侧栏 hook 的入口」用：Workbench 的「添加项目」
 * 以前只开一个项目窗口、不进侧栏列表，同一件事两个入口两种结果。
 */
const CHANNEL_NAME = "pi-sidebar-preferences";
/** 同窗口通知用 window 事件：BroadcastChannel 不会投递给发送者自己。 */
const LOCAL_EVENT = "pi-sidebar-preferences-changed";
/** Host 慢/卡住时不能拖着「添加项目」的后续动作（开窗）一起等。 */
const WRITE_TIMEOUT_MS = 5000;

/**
 * 通知来源标识。
 *
 * 发送方把自己的 origin 带上，订阅方就能忽略「自己刚发的那条」——否则本窗口
 * 每次写盘都会额外拉一次完全相同的 GET，多窗口同时操作时还会互相触发。
 */
export function newSidebarPreferencesOrigin(): string {
  return Math.random().toString(36).slice(2) + Date.now().toString(36);
}

/** 通知所有窗口（含本窗口）「项目列表变了，去拉一次」。 */
export function notifySidebarPreferencesChanged(origin?: string) {
  try {
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent<string | undefined>(LOCAL_EVENT, { detail: origin }));
    }
  } catch {
    // 通知失败不影响落盘。
  }
  try {
    if (typeof BroadcastChannel === "undefined") return;
    const channel = new BroadcastChannel(CHANNEL_NAME);
    channel.postMessage({ type: "changed", origin });
    channel.close();
  } catch {
    // 同上。
  }
}

/** 订阅「项目列表变了」：其它窗口（BroadcastChannel）、同窗口（自定义事件）、
 *  以及 localStorage 兜底（有些环境没有 BroadcastChannel）。返回取消订阅函数。 */
export function onSidebarPreferencesChanged(handler: (origin: string | null) => void): () => void {
  if (typeof window === "undefined") return () => {};
  let channel: BroadcastChannel | null = null;
  if (typeof BroadcastChannel !== "undefined") {
    channel = new BroadcastChannel(CHANNEL_NAME);
    channel.onmessage = (event: MessageEvent<{ origin?: string } | null>) => {
      handler(event.data?.origin ?? null);
    };
  }
  const onStorage = (event: StorageEvent) => {
    if (event.key !== null && event.key !== "pi-sidebar-projects-v1") return;
    handler(null);
  };
  const onLocal = (event: Event) => {
    handler((event as CustomEvent<string | undefined>).detail ?? null);
  };
  window.addEventListener(LOCAL_EVENT, onLocal);
  window.addEventListener("storage", onStorage);
  return () => {
    channel?.close();
    window.removeEventListener(LOCAL_EVENT, onLocal);
    window.removeEventListener("storage", onStorage);
  };
}

/** 把一个目录加进侧栏项目列表；返回是否落盘成功。 */
export async function addSidebarProjectPath(cwd: string): Promise<boolean> {
  const trimmed = (cwd ?? "").trim();
  if (!trimmed) return false;
  try {
    const response = await fetch("/api/sidebar-projects", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ addPaths: [trimmed] }),
      // 没有超时的话，Host 卡住会把这个 await 拖到天荒地老（调用方还要紧接着开窗）。
      signal: typeof AbortSignal !== "undefined" && "timeout" in AbortSignal ? AbortSignal.timeout(WRITE_TIMEOUT_MS) : undefined,
    });
    if (!response.ok) return false;
    notifySidebarPreferencesChanged();
    return true;
  } catch {
    return false;
  }
}
