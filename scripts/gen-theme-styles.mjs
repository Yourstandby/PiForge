/**
 * 主题包生成器：从上游 themePalettes.ts 生成两样东西
 *   1. lib/theme-palettes.ts —— 运行时用的 61 个角色 palette（外观页 swatch、将来的自定义主题）
 *   2. app/globals.css 末尾的 `:root[data-style="…"]` 覆盖块（BEGIN/END 之间整段重写）
 *
 * 用法：node scripts/gen-theme-styles.mjs [--src=PATH]
 * 默认读 D:/Pi/t3code；换机器时传 --src（旧参数 --t3 仍认）。改色请改上游再跑这个脚本，
 * 不要在 globals.css 里手改生成段。
 */
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const srcArg =
  process.argv.find((arg) => arg.startsWith("--src=")) ??
  process.argv.find((arg) => arg.startsWith("--t3="));
const SOURCE_DIR = srcArg ? srcArg.slice(srcArg.indexOf("=") + 1) : "D:/Pi/t3code";
const SOURCE = resolve(SOURCE_DIR, "packages/shared/src/themePalettes.ts");

/**
 * 上游主题角色 → 本项目 CSS 变量。左边是 61 个语义角色，右边是我们 `:root` 里的名字；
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

/** 上游主题 id → 我们自己的 id/label（含改名后的旧名兼容表）。 */
const THEME_RENAMES = { "t3-chat": { id: "pink", label: "Pink" } };
const LEGACY_ALIASES = {
  "t3-code": "default",
  "t3-chat": "pink",
  "t3-chat-dark": "pink",
  "t3-grove": "grove",
  "t3-ocean": "ocean",
  "t3-ember": "ember",
  "t3-iris": "iris",
};

const themes = BUILT_IN_THEMES.map((theme) => {
  const renamed = THEME_RENAMES[theme.id];
  return {
    id: renamed?.id ?? theme.id,
    label: renamed?.label ?? theme.label ?? theme.id,
    light: toVars(theme.colors),
    dark: toVars(getThemeColorsForAppearance(theme, "dark")),
  };
});

// ---- 1. lib/theme-palettes.ts ----
const header = `/**
 * 主题包数据 —— **生成物**，别手改：\`node scripts/gen-theme-styles.mjs\`。
 * 来源上游 themePalettes.ts，角色→变量的映射表在脚本里。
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

/** 旧版主题 id 的兼容映射：localStorage、导出文件里可能还存着老名字。 */
export const LEGACY_THEME_STYLE_ALIASES: Readonly<Record<string, ThemeStyleId>> = {
${Object.entries(LEGACY_ALIASES)
  .map(([from, to]) => `  "${from}": "${to}",`)
  .join("\n")}
};

export function resolveThemeStyleId(id: string): string {
  return LEGACY_THEME_STYLE_ALIASES[id] ?? id;
}
`;
writeFileSync("lib/theme-palettes.ts", palettesTs, "utf8");

// ---- 2. globals.css 生成段 ----
const BEGIN = "/* >>> 主题包样式（生成物：node scripts/gen-theme-styles.mjs → 上游 themePalettes） */";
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
const endMark = current.indexOf(END, start === -1 ? 0 : start);
const tail = endMark === -1 ? "" : current.slice(endMark + END.length);
// 生成段之后还有手写样式（外观偏好等），只重写 BEGIN..END 之间，尾部原样保留。
const head = start === -1 ? current.trimEnd() + "\n" : current.slice(0, start);
writeFileSync(cssPath, head + parts.join("\n\n") + tail, "utf8");

console.log(
  "themes", themes.length,
  "roles", Object.keys(ROLE_TO_VAR).length,
  "vars/theme", Object.keys(themes[0].light).length
);
