"use client";

/**
 * 协作面板的「切走再切回来」记忆：每个标签一份，存在模块级 Map 里。
 *
 * 为什么必须有它：Workbench 里 ChatPane 是常驻挂载、只切 display 的，而
 * CollabSurface 是条件渲染 —— 切到别的标签它就整个卸载，回来时 useState 全归零。
 * 于是人切一下对话，派活进度条、抽屉、筛选、以及**正在写的正文**全被还原成初始态，
 * 看起来像「我刚做的操作丢了」。
 *
 * 与 hooks/useAgentCollaboration.ts 同一个模式（模块级 Map + useSyncExternalStore）：
 * 只在本运行期有效，不落 localStorage —— 这些是「我刚才在做什么」的现场，
 * 不是跨启动该保留的偏好。
 *
 * 存的是**纯数据**：View 与 board 由 Host 推回来，不进这里；只有人手动选出来的
 * 那些选择（选中谁、筛哪一档、草稿写了什么）需要留住。
 */
import { useCallback, useSyncExternalStore } from "react";

export interface CollabUiMemory {
  /** 右栏抽屉选中了谁。 */
  selectedId: string | null;
  /** 左栏筛选：全部 / 阻塞项 / 待批准。 */
  filter: "all" | "blocked" | "pending";
  /** 输入框正文与类型：切标签最容易踩的坑就是草稿被清空。 */
  draft: string;
  kind: string;
  /** 派发锚点与进度阶段：回来了仍要看得见那一轮跑到哪。 */
  decomposeAnchor: number | null;
  progressPhase: string | undefined;
  /** 拆解清单是否展开。 */
  decompOpen: boolean;
  /**
   * 人手动选过的泳道（null = 没选过，交给「进协作即协作」的默认跟随）。
   *
   * 记在这个标签上而不是组件里：面板切走就卸载，ref / useState 全丢，回来时
   * 默认跟随又会把人手动切回的单 Agent 覆盖掉 —— 人看到的是「我按了也不管用」。
   * 从标签栏重新进协作时清空它（见 Workbench.handleCollaborationChange），
   * 这样「进协作 = 协作泳道」的默认值仍然成立。
   */
  lane: "solo" | "collab" | null;
}

export const EMPTY_COLLAB_UI: CollabUiMemory = {
  selectedId: null,
  filter: "all",
  draft: "",
  kind: "note",
  decomposeAnchor: null,
  progressPhase: undefined,
  decompOpen: true,
  lane: null,
};

const state = new Map<string, CollabUiMemory>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

/** 没存过就返回**同一个** EMPTY 引用：useSyncExternalStore 要求快照稳定。 */
export function getCollabUi(key: string | null | undefined): CollabUiMemory {
  if (!key) return EMPTY_COLLAB_UI;
  return state.get(key) ?? EMPTY_COLLAB_UI;
}

export function patchCollabUi(
  key: string | null | undefined,
  patch: Partial<CollabUiMemory>,
): void {
  if (!key) return;
  const previous = state.get(key) ?? EMPTY_COLLAB_UI;
  let changed = false;
  for (const field of Object.keys(patch) as (keyof CollabUiMemory)[]) {
    if (previous[field] !== patch[field]) {
      changed = true;
      break;
    }
  }
  /* 只在真的变了才广播：每次渲染都写一遍会让订阅方无限重渲。 */
  if (!changed) return;
  state.set(key, { ...previous, ...patch });
  emit();
}

/** 标签关掉后清掉记忆，避免 Map 随开关标签无限增长（同 forgetTabCollaboration）。 */
export function forgetCollabUi(key: string): void {
  if (state.delete(key)) emit();
}

export function subscribeCollabUi(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 读某个标签的记忆，返回 [快照, 打补丁函数]。 */
export function useCollabUi(key: string | null | undefined): [CollabUiMemory, (patch: Partial<CollabUiMemory>) => void] {
  const value = useSyncExternalStore(
    subscribeCollabUi,
    () => getCollabUi(key),
    () => EMPTY_COLLAB_UI,
  );
  const patch = useCallback((next: Partial<CollabUiMemory>) => patchCollabUi(key, next), [key]);
  return [value, patch];
}
