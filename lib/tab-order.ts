/**
 * 标签拖动排序的纯函数：把 `fromKey` 挪到 `toKey` 之前 / 之后。
 *
 * 只改顺序，不改任何 tab 对象本身 —— ChatSurface 是按 key 常驻挂载的，
 * 拖动不会让任何一个会话重新挂载、重载 stream 或丢草稿。
 */
export type TabDropSide = "before" | "after";

export function moveTab<T extends { key: string }>(
  tabs: readonly T[],
  fromKey: string,
  toKey: string,
  side: TabDropSide
): T[] {
  const unchanged = [...tabs];
  if (fromKey === toKey) return unchanged;
  const moving = tabs.find((tab) => tab.key === fromKey);
  if (!moving) return unchanged;
  const rest = tabs.filter((tab) => tab.key !== fromKey);
  const anchor = rest.findIndex((tab) => tab.key === toKey);
  if (anchor === -1) return unchanged;
  const insertAt = side === "before" ? anchor : anchor + 1;
  return [...rest.slice(0, insertAt), moving, ...rest.slice(insertAt)];
}

/**
 * 鼠标落在目标标签的哪一半 → 插到它前面还是后面。
 * 单测里用整数算，组件里传 getBoundingClientRect 的左右边界。
 */
export function dropSideFor(clientX: number, left: number, width: number): TabDropSide {
  return clientX < left + width / 2 ? "before" : "after";
}
