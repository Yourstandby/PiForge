/**
 * 标签拖动排序的纯函数：把 `fromKey` 挪到 `toKey` 之前 / 之后。
 *
 * 只改顺序，不改任何 tab 对象本身 —— ChatSurface 是按 key 常驻挂载的，
 * 拖动不会让任何一个会话重新挂载、重载 stream 或丢草稿。
 */
import { normalizeProjectPath } from "./project-color.ts";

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

/**
 * 项目分组：标签条按项目成组排列，同项目的会话永远挨在一起。
 *
 * 归一化复用 `lib/project-color.ts` 的 `normalizeProjectPath()` —— 和左栏项目分组、
 * 项目色块严格同源，否则「D:\repo」与「D:/repo/」会被分成两组、颜色还不同。
 * 用 `projectOf` 回调而非要求 tab 自带 cwd：宿主的 ChatTab 把 cwd 放在
 * `session?.cwd ?? newSessionCwd`，不该为了排序往类型上贴字段。
 */
export function projectKeyOf(cwd: string | null | undefined): string {
  return normalizeProjectPath(cwd) || "__none__";
}

/** 稳定分组：组顺序 = 项目首次出现的顺序，组内保持传入的相对顺序（幂等）。 */
export function orderTabsByProject<T extends { key: string }>(
  tabs: readonly T[],
  projectOf: (tab: T) => string,
): T[] {
  const groups = new Map<string, T[]>();
  for (const tab of tabs) {
    const groupKey = projectOf(tab);
    const bucket = groups.get(groupKey);
    if (bucket) bucket.push(tab);
    else groups.set(groupKey, [tab]);
  }
  return [...groups.values()].flat();
}

/**
 * 拖动排序：同项目内调单个标签，跨项目时移动**整个项目组**。
 *
 * 跨组不能「单个标签换组」：标签的项目归属由会话 cwd 决定，那样会造出一个不属于
 * 任何项目的标签。所以跨组拖动 = 把这个项目整块搬到目标组前/后。
 */
export function moveTabGrouped<T extends { key: string }>(
  tabs: readonly T[],
  projectOf: (tab: T) => string,
  fromKey: string,
  toKey: string,
  side: TabDropSide,
): T[] {
  const ordered = orderTabsByProject(tabs, projectOf);
  const moving = ordered.find((tab) => tab.key === fromKey);
  const anchor = ordered.find((tab) => tab.key === toKey);
  if (!moving || !anchor) return [...tabs];
  const movingProject = projectOf(moving);
  const anchorProject = projectOf(anchor);
  if (movingProject === anchorProject) {
    // 同组：限制在该组内部排序，避免把标签拖出项目。
    const group = ordered.filter((tab) => projectOf(tab) === movingProject);
    const queue = moveTab(group, fromKey, toKey, side);
    let cursor = 0;
    return ordered.map((tab) => (projectOf(tab) === movingProject ? queue[cursor++]! : tab));
  }
  const blocks: Array<{ project: string; tabs: T[] }> = [];
  for (const tab of ordered) {
    const project = projectOf(tab);
    const last = blocks[blocks.length - 1];
    if (last && last.project === project) last.tabs.push(tab);
    else blocks.push({ project, tabs: [tab] });
  }
  const fromIndex = blocks.findIndex((block) => block.project === movingProject);
  if (fromIndex === -1) return [...tabs];
  const [block] = blocks.splice(fromIndex, 1);
  if (!block) return [...tabs];
  const restIndex = blocks.findIndex((candidate) => candidate.project === anchorProject);
  if (restIndex === -1) return [...tabs];
  blocks.splice(side === "before" ? restIndex : restIndex + 1, 0, block);
  return blocks.flatMap((candidate) => candidate.tabs);
}
