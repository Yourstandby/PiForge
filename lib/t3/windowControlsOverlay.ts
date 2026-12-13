"use client";

/**
 * T3 的 `~/lib/windowControlsOverlay` 里，搬过来的基元只用到 `useNativeTitlebarHeight`
 * （tooltip / command 要按 Windows 的标题栏高度让出位置）。
 *
 * shortcut: PiForge 的窗口没有用 Window Controls Overlay（`env(titlebar-area-*)` 恒为 0），
 * 所以这里直接返回 0；哪天主进程开了 WCO，这里要换成读 `titlebar-area-height` 的
 * useSyncExternalStore 实现（T3 的原版是 30 行，见其 lib/windowControlsOverlay.ts）。
 */
export function useNativeTitlebarHeight(): number {
  return 0;
}
