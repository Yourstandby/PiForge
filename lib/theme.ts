/**
 * 界面明暗（夜晚模式）的唯一写入口。
 *
 * 令牌与字面量映射都在 `app/globals.css` 的 `:root[data-theme="dark"]` 里，
 * 这里只负责：解析偏好（跟随系统 / 浅色 / 深色）→ 把结果写到
 * `<html data-theme>` + `color-scheme`，并持久化到 localStorage。
 *
 * 首屏防闪烁由 `app/layout.tsx` 里的内联脚本负责（在 React 之前跑一次），
 * 之后由 `components/ThemeBoot.tsx` 挂载时再校正并监听系统主题变化。
 */
import { getElectronApi } from "./electron-api.ts";
import { THEME_STYLES, resolveThemeStyleId, type ThemeStyleId } from "./theme-palettes.ts";
import { findCustomTheme } from "./custom-themes.ts";
import {
  applyAppearancePrefs,
  readAppearancePrefs,
  resetContrastOverrides,
} from "./appearance-prefs.ts";
import type { TranslationKey } from "./i18n/index.ts";

export type ThemePreference = "system" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";

export const THEME_STORAGE_KEY = "pi-theme";
/** 主题包与明暗偏好分开存：同一套主题包要能跑浅色和深色。 */
export const THEME_STYLE_STORAGE_KEY = "pi-theme-style";

export const THEME_OPTIONS: ReadonlyArray<{
  labelKey: TranslationKey;
  value: ThemePreference;
}> = [
  { labelKey: "settings.theme.system", value: "system" },
  { labelKey: "settings.theme.light", value: "light" },
  { labelKey: "settings.theme.dark", value: "dark" },
];

export function readStoredTheme(): ThemePreference {
  if (typeof window === "undefined") return "system";
  try {
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
    return raw === "light" || raw === "dark" || raw === "system"
      ? raw
      : "system";
  } catch {
    return "system";
  }
}

export function resolveTheme(preference: ThemePreference): ResolvedTheme {
  if (preference !== "system") return preference;
  if (typeof window === "undefined" || typeof window.matchMedia !== "function")
    return "light";
  return window.matchMedia("(prefers-color-scheme: dark)").matches
    ? "dark"
    : "light";
}

export function readStoredThemeStyle(): ThemeStyleId | string {
  if (typeof window === "undefined") return "default";
  try {
    const raw = window.localStorage.getItem(THEME_STYLE_STORAGE_KEY);
    if (!raw) return "default";
    // 旧版 id（老名字）先折成现在的 id，不让升级后掉回默认主题。
    const id = resolveThemeStyleId(raw);
    if (id in THEME_STYLES) return id as ThemeStyleId;
    // 自定义主题存在 localStorage 里，被删掉后残留的 id 要退回默认，别留个空 data-style。
    return findCustomTheme(id) ? id : "default";
  } catch {
    return "default";
  }
}

export function saveThemeStyle(id: ThemeStyleId): void {
  try {
    window.localStorage.setItem(THEME_STYLE_STORAGE_KEY, resolveThemeStyleId(id));
  } catch {
    // private mode / restricted storage
  }
}

/**
 * 切主题包：只写 `<html data-style>`，铺色全在 globals.css 生成好的
 * `:root[data-style="…"]` 块里 —— 明暗仍由 `data-theme` 决定，两者正交。
 */
/** 上一次由自定义主题写进 :root 的变量名，换主题时要逐条清掉（内联优先级最高）。 */
let appliedCustomVars: string[] = [];

export function applyThemeStyle(rawId: ThemeStyleId | string): void {
  if (typeof document === "undefined") return;
  const id = resolveThemeStyleId(rawId) as ThemeStyleId;
  const root = document.documentElement;
  // 对比度那层内联 color-mix 得先撤掉，否则它会把上一套主题的颜色当基准读回来。
  resetContrastOverrides();
  for (const name of appliedCustomVars) root.style.removeProperty(name);
  appliedCustomVars = [];
  if (id === "default") {
    delete root.dataset.style;
    applyAppearancePrefs(readAppearancePrefs());
    return;
  }
  root.dataset.style = id;
  // 内建主题包的颜色在 globals.css 生成段里；自定义主题没有那段 CSS，只能写内联变量。
  const custom = id in THEME_STYLES ? null : findCustomTheme(id);
  const vars = custom ? (root.dataset.theme === "dark" ? custom.dark : custom.light) : null;
  for (const [name, value] of Object.entries(vars ?? {})) {
    root.style.setProperty(name, value);
    appliedCustomVars.push(name);
  }
  applyAppearancePrefs(readAppearancePrefs());
}

export function applyTheme(preference: ThemePreference): ResolvedTheme {
  const resolved = resolveTheme(preference);
  if (typeof document !== "undefined") {
    const root = document.documentElement;
    root.dataset.theme = resolved;
    applyThemeStyle(readStoredThemeStyle());
    root.style.colorScheme = resolved;
    // 右上角三个原生窗口按钮由 Electron 画在渲染层之上，颜色只能经 IPC 同步；
    // 否则切到深色后标题栏换成 #1f232a，按钮区还停在启动时那一档。
    getElectronApi()?.setTheme?.(resolved);
  }
  return resolved;
}

export function saveThemePreference(preference: ThemePreference): void {
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, preference);
  } catch {
    // private mode / restricted storage
  }
}

/**
 * 跟随系统时订阅 prefers-color-scheme 变化。返回取消订阅函数。
 * 偏好不是 `system` 时不做任何事。
 */
export function watchSystemTheme(
  preference: ThemePreference,
  onChange: (resolved: ResolvedTheme) => void,
): () => void {
  if (preference !== "system" || typeof window === "undefined") return () => {};
  const media = window.matchMedia?.("(prefers-color-scheme: dark)");
  if (!media) return () => {};
  const listener = (event: MediaQueryListEvent) =>
    onChange(event.matches ? "dark" : "light");
  media.addEventListener("change", listener);
  return () => media.removeEventListener("change", listener);
}
