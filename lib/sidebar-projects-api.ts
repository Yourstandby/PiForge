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

/** 通知所有窗口（含本窗口）「项目列表变了，去拉一次」。 */
export function notifySidebarPreferencesChanged() {
  try {
    if (typeof window !== "undefined") window.dispatchEvent(new Event(LOCAL_EVENT));
  } catch {
    // 通知失败不影响落盘。
  }
  try {
    if (typeof BroadcastChannel === "undefined") return;
    const channel = new BroadcastChannel(CHANNEL_NAME);
    channel.postMessage({ type: "changed" });
    channel.close();
  } catch {
    // 同上。
  }
}

/** 订阅「项目列表变了」：其它窗口（BroadcastChannel）、同窗口（自定义事件）、
 *  以及 localStorage 兜底（有些环境没有 BroadcastChannel）。返回取消订阅函数。 */
export function onSidebarPreferencesChanged(handler: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  let channel: BroadcastChannel | null = null;
  if (typeof BroadcastChannel !== "undefined") {
    channel = new BroadcastChannel(CHANNEL_NAME);
    channel.onmessage = handler;
  }
  const onStorage = (event: StorageEvent) => {
    if (event.key !== null && event.key !== "pi-sidebar-projects-v1") return;
    handler();
  };
  window.addEventListener(LOCAL_EVENT, handler);
  window.addEventListener("storage", onStorage);
  return () => {
    channel?.close();
    window.removeEventListener(LOCAL_EVENT, handler);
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
    });
    if (!response.ok) return false;
    notifySidebarPreferencesChanged();
    return true;
  } catch {
    return false;
  }
}
