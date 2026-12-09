"use client";

/**
 * 选中态：左栏、右栏、抽屉三处共用一份，但谁都不必知道对方存在。
 *
 * 以前它散在 CollabSurface 里，靠一个 setSelectedId 传遍三个组件 —— 想加第二条
 * 联动（右栏选中 → 左栏滚过去）就得再插一个 prop。收进 hook 后，两侧只操作「选中谁」，
 * 作用域由使用者自己决定。
 */
import { useCallback, useState } from "react";

export function useCollabSelection(initial: string | null = null) {
  const [selectedId, setSelectedId] = useState<string | null>(initial);
  /** 再点一次同一个人 = 收起（右栏与左栏都按这个手势）。 */
  const toggle = useCallback((id: string) => {
    setSelectedId((current) => (current === id ? null : id));
  }, []);
  const pick = useCallback((id: string) => setSelectedId(id), []);
  const clear = useCallback(() => setSelectedId(null), []);
  return { selectedId, setSelectedId, toggle, pick, clear };
}
