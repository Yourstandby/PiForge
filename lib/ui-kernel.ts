"use client";

import { useSyncExternalStore } from "react";

/**
 * 界面内核：会话区用哪一套 UI 渲染。
 *
 * - `piforge`：现状（`components/ChatSurface` + `Transcript`），默认，不动。
 * - `t3`：`components/t3/**` 那套移植层（`T3SessionView`）。
 *
 * 为什么是 localStorage 而不是 settings 接口：它纯粹是渲染层开关，宿主/会话文件一个字都不用改，
 * 换掉只需刷新。放服务端会让「切内核」变成一次写盘往返，收益为零。
 * 和 `pi-theme` 一样：读写在同一个模块里，避免第二处写入口。
 */
export type UiKernel = "piforge" | "t3";

export const UI_KERNEL_STORAGE_KEY = "pi-ui-kernel";
const CHANGE_EVENT = "pi-ui-kernel-change";

export function readStoredKernel(): UiKernel {
  if (typeof window === "undefined") return "piforge";
  try {
    return window.localStorage.getItem(UI_KERNEL_STORAGE_KEY) === "t3" ? "t3" : "piforge";
  } catch {
    return "piforge";
  }
}

/**
 * 把内核写到 `<html data-ui-kernel>`：外壳配色（app/t3.css 里的映射块）读它。
 * 首屏由 app/layout.tsx 的内联脚本先写一次，避免刷新时闪一下 PiForge 配色。
 */
export function applyKernel(kernel: UiKernel): void {
  if (typeof document === "undefined") return;
  document.documentElement.dataset.uiKernel = kernel;
}

export function saveKernelPreference(kernel: UiKernel): void {
  try {
    window.localStorage.setItem(UI_KERNEL_STORAGE_KEY, kernel);
  } catch {
    /* 隐私模式下写不进去：本次会话仍然生效（事件照发）。 */
  }
  applyKernel(kernel);
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

function subscribe(onChange: () => void): () => void {
  // 另一个窗口改了也要跟着切：storage 事件只在别的标签页触发，正好补上。
  // 顺手重写 <html data-ui-kernel>：外壳配色靠它，不加这一步另一个窗口切了内核、
  // 这个窗口的组件换了但外壳颜色还是旧的。
  const handler = () => {
    applyKernel(readStoredKernel());
    onChange();
  };
  window.addEventListener(CHANGE_EVENT, handler);
  window.addEventListener("storage", handler);
  return () => {
    window.removeEventListener(CHANGE_EVENT, handler);
    window.removeEventListener("storage", handler);
  };
}

/** 服务端渲染恒为默认内核，避免首屏与客户端不一致（内核只影响会话区）。 */
export function useUiKernel(): UiKernel {
  return useSyncExternalStore(subscribe, readStoredKernel, () => "piforge" as const);
}
