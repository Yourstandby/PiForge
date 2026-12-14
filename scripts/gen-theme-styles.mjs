/**
 * 主题包生成器：从 t3code 的 themePalettes.ts 生成两样东西
 *   1. lib/theme-palettes.ts —— 运行时用的 61 个角色 palette（外观页 swatch、将来的自定义主题）
 *   2. app/globals.css 末尾的 `:root[data-style="…"]` 覆盖块（BEGIN/END 之间整段重写）
 *
 * 用法：node scripts/gen-theme-styles.mjs [--t3=PATH]
 * 默认读 D:/Pi/t3code；换机器时传 --t3。改色请改 t3code 侧再跑这个脚本，
 * 不要在 globals.css 里手改生成段。
 */
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const t3Arg = process.argv.find((arg) => arg.startsWith("--t3="));
const T3_DIR = t3Arg ? t3Arg.slice(5) : "D:/Pi/t3code";
const SOURCE = resolve(T3_DIR, "packages/shared/src/themePalettes.ts");

/**
 * t3 角色 → 本项目 CSS 变量。左边是 t3 的 61 个语义角色，右边是我们 `:root` 里的名字；
 * 标「预留」的那批是这一轮新加的空令牌 —— 目前没有组件用，但主题包已经能覆盖它们，
 * 以后做终端/搜索高亮/工具条时直接引用，不要再写死颜色。
 */
const ROLE_TO_VAR = {
  canvas: "--bg",
  chrome: "--bg-panel",
  toolbar: "--toolbar",
  toolbarForeground: "--toolbar-fg",
  toolbarBorder: "--toolbar-border",
  toolbarControl: "--toolbar-control",
  toolbarControlForeground: "--toolbar-control-fg",
  toolbarControlHover: "--toolbar-control-hover",
  surface: "--bg-elevated",
  surfaceRaised: "--material-popover",
  surfaceOverlay: "--surface-overlay",
  text: "--text",
  textMuted: "--text-muted",
  border: "--border",
  input: "--input",
  focus: "--focus",
  accent: "--accent",
  accentForeground: "--accent-contrast",
  secondary: "--secondary",
  secondaryForeground: "--secondary-fg",
  muted: "--muted",
  mutedForeground: "--muted-fg",
  placeholder: "--placeholder",
  secondaryLabel: "--secondary-label",
  iconMuted: "--text-dim",
  error: "--danger",
  errorForeground: "--danger-fg",
  errorSurface: "--danger-surface",
  warning: "--warning",
  warningForeground: "--warning-fg",
  warningSurface: "--warning-surface",
  update: "--update",
  updateForeground: "--update-fg",
  updateSurface: "--update-surface",
  accentSurface: "--accent-soft",
  accentSurfaceForeground: "--accent-soft-fg",
  messageSurface: "--message-surface",
  messageForeground: "--message-fg",
  messageAction: "--message-action",
  messageActionForeground: "--message-action-fg",
  messageActionHover: "--message-action-hover",
  codeBackground: "--code-bg",
  codeForeground: "--code-fg",
  searchMatchBackground: "--search-match-bg",
  searchMatchForeground: "--search-match-fg",
  searchMatchActiveBackground: "--search-match-active-bg",
  searchMatchActiveForeground: "--search-match-active-fg",
  sidebar: "--sidebar",
  sidebarForeground: "--sidebar-fg",
  sidebarMutedForeground: "--sidebar-muted-fg",
  sidebarControlSurface: "--sidebar-control-surface",
  sidebarRowHover: "--bg-hover",
  sidebarRowActive: "--sidebar-row-active",
  sidebarRowSelected: "--bg-selected",
  sidebarBorder: "--divider",
  terminalBackground: "--terminal-bg",
  terminalForeground: "--terminal-fg",
  terminalCursor: "--terminal-cursor",
  terminalSelection: "--terminal-selection",
  terminalScrollbar: "--terminal-scrollbar",
  terminalScrollbarHover: "--terminal-scrollbar-hover",
};

const themeModule = await import(pathToFileURL(SOURCE).href);
const { BUILT_IN_THEMES, getThemeColorsForAppearance } = themeModule;

function toVars(colors) {
  const out = {};
  for (const [role, cssVar] of Object.entries(ROLE_TO_VAR)) {
    const value = colors?.[role];
    if (typeof value === "string") out[cssVar] = value;
  }
  return out;
}

const themes = BUILT_IN_THEMES.map((theme) => ({
  id: theme.id,
  label: theme.label ?? theme.id,
  light: toVars(theme.colors),
  dark: toVars(getThemeColorsForAppearance(theme, "dark")),
}));

// ---- 1. lib/theme-palettes.ts ----
const header = `/**
 * 主题包数据 —— **生成物**，别手改：\`node scripts/gen-theme-styles.mjs\`。
 * 来源 t3code \`packages/shared/src/themePalettes.ts\`，角色→变量的映射表在脚本里。
 *
 * 值是 oklch()，Electron/Chromium 原生支持。明暗两套并存：切主题只改
 * \`<html data-style>\`，明暗仍由 \`data-theme\` 决定（见 lib/theme.ts）。
 */
`;
const paletteEntries = themes
  .map((theme) => {
    const lines = (vars) =>
      Object.entries(vars)
        .map(([key, value]) => `      "${key}": "${value}",`)
        .join("\n");
    return `  "${theme.id}": {
    label: "${theme.label}",
    light: {
${lines(theme.light)}
    },
    dark: {
${lines(theme.dark)}
    },
  },`;
  })
  .join("\n");

const palettesTs = `${header}
export type ThemeVars = Record<string, string>;

export interface ThemeStyle {
  label: string;
  light: ThemeVars;
  dark: ThemeVars;
}

/** 内置主题包。"default" 不在表里 —— 它就是 globals.css 的 :root，切回默认等于清掉覆盖。 */
export const THEME_STYLES = {
${paletteEntries}
} as const satisfies Record<string, ThemeStyle>;

export type ThemeStyleId = "default" | keyof typeof THEME_STYLES;

export const THEME_STYLE_IDS: ReadonlyArray<Exclude<ThemeStyleId, "default">> = Object.keys(
  THEME_STYLES
) as Array<Exclude<ThemeStyleId, "default">>;
`;
writeFileSync("lib/theme-palettes.ts", palettesTs, "utf8");

// ---- 2. globals.css 生成段 ----
const BEGIN = "/* >>> 主题包样式（生成物：node scripts/gen-theme-styles.mjs → t3code themePalettes） */";
const END = "/* <<< 主题包样式 */";
const block = (selector, vars) =>
  selector + " {\n" + Object.entries(vars).map(([k, v]) => "  " + k + ": " + v + ";").join("\n") + "\n}";
const parts = [BEGIN];
for (const theme of themes) {
  parts.push(block(':root[data-style="' + theme.id + '"]', theme.light));
  parts.push(block(':root[data-style="' + theme.id + '"][data-theme="dark"]', theme.dark));
}
parts.push(END);

const cssPath = "app/globals.css";
const current = readFileSync(cssPath, "utf8");
const start = current.indexOf(BEGIN);
const stripped = start === -1 ? current : current.slice(0, start).trimEnd() + "\n";
writeFileSync(cssPath, stripped + "\n" + parts.join("\n\n") + "\n", "utf8");

console.log(
  "themes", themes.length,
  "roles", Object.keys(ROLE_TO_VAR).length,
  "vars/theme", Object.keys(themes[0].light).length
);
