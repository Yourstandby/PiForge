/**
 * VS Code 颜色主题导入（照 t3code 的 vscodeThemeImport 思路做的精简版）。
 *
 * 只取 VS Code 的 `colors` 表（`tokenColors` 是语法高亮，我们没有对应的令牌层）：
 * 按下面的来源表挑出我们认识的变量，做 alpha 合成、补文字颜色、按亮度判明暗，
 * 最后产出一个普通 CustomTheme —— 和 `piforge-theme@1` 走同一套校验与持久化。
 *
 * 没做的事（t3 有）：display-p3 色彩空间转换、hc-black 特例、语法高亮。
 */
import type { CustomTheme } from "./custom-themes.ts";

/** 我们的 CSS 变量 ← VS Code `colors` 键（按顺序取第一个存在的）。 */
const VAR_SOURCES: Record<string, string[]> = {
  "--bg": ["editor.background", "sideBar.background"],
  "--bg-panel": ["sideBar.background", "editorGroupHeader.tabsBackground", "editor.background"],
  "--bg-elevated": ["editorWidget.background", "panel.background", "editor.background"],
  "--material-popover": ["editorSuggestWidget.background", "editorWidget.background"],
  "--surface-overlay": ["editorHoverWidget.background", "editorWidget.background"],
  "--bg-hover": ["list.hoverBackground", "toolbar.hoverBackground"],
  "--bg-selected": ["list.activeSelectionBackground", "editor.selectionBackground"],
  "--border": ["panel.border", "editorGroup.border", "editorWidget.border"],
  "--divider": ["sideBar.border", "panel.border"],
  "--text": ["editor.foreground", "foreground"],
  "--text-strong": ["editor.foreground", "foreground"],
  "--text-muted": ["descriptionForeground", "sideBar.foreground"],
  "--text-dim": ["input.placeholderForeground", "placeholderForeground"],
  "--accent": ["focusBorder", "button.background", "activityBar.activeBorder", "textLink.foreground"],
  "--accent-contrast": ["button.foreground"],
  "--accent-soft": ["list.inactiveSelectionBackground", "editor.wordHighlightBackground"],
  "--danger": ["errorForeground", "editorError.foreground"],
  "--warning": ["editorWarning.foreground", "editorWarning.border"],
  "--success": ["gitDecoration.addedResourceForeground", "testing.iconPassed"],
  "--input": ["input.background"],
  "--focus": ["focusBorder"],
  "--placeholder": ["input.placeholderForeground", "placeholderForeground"],
  "--sidebar": ["sideBar.background"],
  "--sidebar-fg": ["sideBar.foreground"],
  "--sidebar-muted-fg": ["sideBar.foreground"],
  "--sidebar-row-hover": ["list.hoverBackground"],
  "--sidebar-row-selected": ["list.activeSelectionBackground"],
  "--sidebar-row-active": ["list.inactiveSelectionBackground"],
  "--terminal-bg": ["terminal.background", "panel.background"],
  "--terminal-fg": ["terminal.foreground"],
  "--terminal-cursor": ["terminalCursor.foreground", "terminal.foreground"],
  "--terminal-selection": ["terminal.selectionBackground"],
  "--search-match-bg": ["editor.findMatchHighlightBackground"],
  "--search-match-active-bg": ["editor.findMatchBackground"],
  "--code-bg": ["textCodeBlock.background"],
  "--message-surface": ["notifications.background"],
};

type Rgba = { r: number; g: number; b: number; a: number };

/** 去掉 JSONC 的注释与尾逗号（字符串内的原样保留）。 */
export function stripJsonc(text: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (ch === "\\") {
        out += next ?? "";
        i += 1;
      } else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i += 1;
      out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
      i += 1;
      continue;
    }
    out += ch;
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

function parseColor(value: string): Rgba | null {
  const raw = value.trim();
  const hex = /^#([0-9a-fA-F]{3,8})$/.exec(raw);
  if (hex) {
    const digits = hex[1]!;
    const expand = (part: string) => Number.parseInt(part, 16);
    if (digits.length === 3 || digits.length === 4) {
      const [r, g, b, a] = digits.split("").map((part) => expand(part + part));
      return { r: r!, g: g!, b: b!, a: digits.length === 4 ? a! / 255 : 1 };
    }
    if (digits.length === 6 || digits.length === 8) {
      const r = expand(digits.slice(0, 2));
      const g = expand(digits.slice(2, 4));
      const b = expand(digits.slice(4, 6));
      const a = digits.length === 8 ? expand(digits.slice(6, 8)) / 255 : 1;
      return { r, g, b, a };
    }
    return null;
  }
  const rgb = /^rgba?\(([^)]+)\)$/i.exec(raw);
  if (rgb) {
    const parts = rgb[1]!.split(/[,\s/]+/).filter(Boolean).map(Number.parseFloat);
    if (parts.length < 3 || parts.some((part) => !Number.isFinite(part))) return null;
    return { r: parts[0]!, g: parts[1]!, b: parts[2]!, a: parts[3] ?? 1 };
  }
  return null;
}

const toHex = (value: number) =>
  Math.max(0, Math.min(255, Math.round(value))).toString(16).padStart(2, "0");

/** 半透明色按画布合成成不透明 hex：我们直接覆盖 `--*`，不能留 alpha。 */
function composite(color: Rgba, canvas: Rgba): string {
  const mix = (fg: number, bg: number) => fg * color.a + bg * (1 - color.a);
  return `#${toHex(mix(color.r, canvas.r))}${toHex(mix(color.g, canvas.g))}${toHex(mix(color.b, canvas.b))}`;
}

function luminance(color: Rgba): number {
  const decode = (channel: number) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * decode(color.r) + 0.7152 * decode(color.g) + 0.0722 * decode(color.b);
}

function slugId(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  // vsc- 前缀保证撞不上保留 id（default / system / light / dark / 内建主题包）。
  return `vsc-${slug || "theme"}`;
}

export function isVscodeThemeFile(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const colors = (value as { colors?: unknown }).colors;
  return !!colors && typeof colors === "object" && !Array.isArray(colors);
}

export function convertVscodeTheme(value: unknown): CustomTheme | null {
  if (!isVscodeThemeFile(value)) return null;
  const obj = value as { name?: unknown; type?: unknown; colors: Record<string, unknown> };
  const colors = obj.colors;

  const canvasSource = ["editor.background", "sideBar.background", "panel.background"]
    .map((key) => (typeof colors[key] === "string" ? parseColor(colors[key] as string) : null))
    .find((color) => color !== null);
  if (!canvasSource) return null;
  const canvas = { ...canvasSource, a: 1 };

  const type = typeof obj.type === "string" ? obj.type.toLowerCase() : null;
  const dark =
    type === "dark" || type === "hc-black" ? true : type ? false : luminance(canvas) < 0.179;

  const vars: Record<string, string> = {};
  for (const [cssVar, sources] of Object.entries(VAR_SOURCES)) {
    for (const source of sources) {
      const raw = colors[source];
      if (typeof raw !== "string") continue;
      const parsed = parseColor(raw);
      if (!parsed) continue;
      vars[cssVar] = composite(parsed, canvas);
      break;
    }
  }
  // 文字色缺失时按画布亮度补一个，否则导进来会变成"看不见字"的主题。
  if (!vars["--text"]) {
    const text = dark ? { r: 230, g: 230, b: 234, a: 1 } : { r: 31, g: 41, b: 55, a: 1 };
    vars["--text"] = composite(text, canvas);
    vars["--text-strong"] = vars["--text"];
  }
  if (vars["--accent"] && !vars["--accent-contrast"]) {
    const accent = parseColor(vars["--accent"])!;
    const contrast = luminance(accent) > 0.45 ? { r: 17, g: 24, b: 39, a: 1 } : { r: 255, g: 255, b: 255, a: 1 };
    vars["--accent-contrast"] = composite(contrast, canvas);
  }
  if (Object.keys(vars).length === 0) return null;

  const label = (typeof obj.name === "string" && obj.name.trim()) || "VS Code Theme";
  return {
    id: slugId(label),
    label: label.slice(0, 48),
    // VS Code 主题只描述一种明暗；两边写同一份，切明暗也不会掉回内置配色。
    light: vars,
    dark: vars,
  };
}
