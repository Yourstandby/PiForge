/**
 * 外观偏好（搬 t3 外观页的「界面」「字体排版」两节）：一条 localStorage 记录 + 运行期写 CSS 变量。
 *
 * 值域在这里收口（界面只出档位），globals.css 里全部带默认值兜底，
 * 所以没玩过外观页的用户拿到的是与之前完全一致的渲染结果。
 */
export const APPEARANCE_PREFS_STORAGE_KEY = "pi-appearance-prefs";

export type ChatWidth = "comfortable" | "wide" | "full";

export interface AppearancePrefs {
  /** 对比度百分比：100 = 原样，<100 往背景色淡化，>100 往前景黑/白加深。 */
  contrast: number;
  /** 菜单/对话框的不透明度百分比：100 = 完全不透明（现状）。 */
  surfaceSolidity: number;
  /** 面板开合动画时长，0 = 关闭。 */
  panelAnimMs: number;
  chatWidth: ChatWidth;
  /** 代码块/预览的字号 px。 */
  codeFontSize: number;
  /** 字体族名，空串 = 跟随系统默认栈。 */
  interfaceFont: string;
  monoFont: string;
  fontSmoothing: boolean;
  wrapCode: boolean;
}

export const DEFAULT_APPEARANCE_PREFS: AppearancePrefs = {
  contrast: 100,
  surfaceSolidity: 100,
  panelAnimMs: 160,
  chatWidth: "comfortable",
  codeFontSize: 13,
  interfaceFont: "",
  monoFont: "",
  fontSmoothing: true,
  wrapCode: false,
};

export const CONTRAST_CHOICES = [90, 100, 115, 130] as const;
export const SOLIDITY_CHOICES = [72, 88, 100] as const;
export const PANEL_ANIM_CHOICES = [0, 160, 280] as const;
export const CODE_FONT_SIZE_CHOICES = [12, 13, 15] as const;
export const CHAT_WIDTH_CHOICES: readonly ChatWidth[] = ["comfortable", "wide", "full"];
export const INTERFACE_FONT_CHOICES = ["", "Inter", "Georgia"] as const;
export const MONO_FONT_CHOICES = ["", "JetBrains Mono", "Consolas"] as const;

const CHAT_WIDTH_VALUES: Record<ChatWidth, string> = {
  comfortable: "48rem",
  wide: "64rem",
  full: "none",
};

const SANS_FALLBACK =
  'ui-sans-serif, system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';
const MONO_FALLBACK = "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";

/** 只改「边界 + 弱化文本」这几档，正文颜色不动——否则整页都会跟着发灰/发死。 */
const CONTRAST_TOKENS = [
  "--border",
  "--color-border",
  "--color-border-subtle",
  "--color-divider",
  "--color-line",
  "--color-text-muted",
  "--color-text-dim",
  "--color-ink-muted",
  "--color-ink-faint",
] as const;

function clampToChoices(value: unknown, choices: readonly number[], fallback: number): number {
  const n = typeof value === "number" ? value : Number(value);
  return choices.includes(n) ? n : fallback;
}

function pickString<T extends string>(value: unknown, choices: readonly T[], fallback: T): T {
  return typeof value === "string" && (choices as readonly string[]).includes(value)
    ? (value as T)
    : fallback;
}

/** localStorage / 旧版本记录进来先过一遍，坏字段逐个退回默认值。 */
export function normalizeAppearancePrefs(raw: unknown): AppearancePrefs {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    contrast: clampToChoices(obj.contrast, CONTRAST_CHOICES, DEFAULT_APPEARANCE_PREFS.contrast),
    surfaceSolidity: clampToChoices(
      obj.surfaceSolidity,
      SOLIDITY_CHOICES,
      DEFAULT_APPEARANCE_PREFS.surfaceSolidity,
    ),
    panelAnimMs: clampToChoices(obj.panelAnimMs, PANEL_ANIM_CHOICES, DEFAULT_APPEARANCE_PREFS.panelAnimMs),
    chatWidth: pickString(obj.chatWidth, CHAT_WIDTH_CHOICES, DEFAULT_APPEARANCE_PREFS.chatWidth),
    codeFontSize: clampToChoices(
      obj.codeFontSize,
      CODE_FONT_SIZE_CHOICES,
      DEFAULT_APPEARANCE_PREFS.codeFontSize,
    ),
    interfaceFont: pickString(obj.interfaceFont, INTERFACE_FONT_CHOICES, ""),
    monoFont: pickString(obj.monoFont, MONO_FONT_CHOICES, ""),
    fontSmoothing: typeof obj.fontSmoothing === "boolean" ? obj.fontSmoothing : true,
    wrapCode: typeof obj.wrapCode === "boolean" ? obj.wrapCode : false,
  };
}

export function readAppearancePrefs(): AppearancePrefs {
  if (typeof window === "undefined") return DEFAULT_APPEARANCE_PREFS;
  try {
    const text = window.localStorage.getItem(APPEARANCE_PREFS_STORAGE_KEY);
    return text ? normalizeAppearancePrefs(JSON.parse(text)) : DEFAULT_APPEARANCE_PREFS;
  } catch {
    return DEFAULT_APPEARANCE_PREFS;
  }
}

export function saveAppearancePrefs(prefs: AppearancePrefs): void {
  try {
    window.localStorage.setItem(APPEARANCE_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // private mode / restricted storage
  }
}

/**
 * 对比度走 color-mix：把令牌「当时算出来的原值」写进 color-mix 再内联覆盖，
 * 这样 hex / oklch / 主题包 / 自定义主题都能直接用，不必在 JS 里解析颜色。
 * 上一轮写过什么记在 contrastBases 里，重算前先还原（否则会把自己的结果当基准读回来）。
 */
let contrastBases: Array<{ name: string; base: string; inline: boolean }> | null = null;

export function resetContrastOverrides(): void {
  if (typeof document === "undefined" || !contrastBases) return;
  const root = document.documentElement;
  for (const entry of contrastBases) {
    if (entry.inline) root.style.setProperty(entry.name, entry.base);
    else root.style.removeProperty(entry.name);
  }
  contrastBases = null;
}

function applyContrast(root: HTMLElement, contrast: number): void {
  resetContrastOverrides();
  if (contrast === 100) return;

  if (typeof getComputedStyle !== "function") return;
  const computed = getComputedStyle(root);
  contrastBases = [];
  for (const name of CONTRAST_TOKENS) {
    const base = computed.getPropertyValue(name).trim();
    if (!base || base.includes("color-mix")) continue;
    const inline = root.style.getPropertyValue(name).trim() !== "";
    contrastBases.push({ name, base, inline });
    root.style.setProperty(
      name,
      contrast > 100
        ? `color-mix(in srgb, ${base} 100%, var(--app-contrast-target) ${contrast - 100}%)`
        : `color-mix(in srgb, ${base} ${contrast}%, var(--bg) ${100 - contrast}%)`,
    );
  }
}

export function applyAppearancePrefs(prefs: AppearancePrefs): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  // 测试/SSR 里 documentElement 可能只是个没有 style API 的壳，直接跳过。
  if (!root?.style || typeof root.style.setProperty !== "function") return;
  const set = (name: string, value: string) => {
    if (value === "") root.style.removeProperty(name);
    else root.style.setProperty(name, value);
  };

  set("--app-surface-alpha", `${prefs.surfaceSolidity}%`);
  set("--app-surface-blur", prefs.surfaceSolidity >= 100 ? "0px" : `${Math.round((100 - prefs.surfaceSolidity) * 0.35)}px`);
  set("--app-panel-anim", `${prefs.panelAnimMs}ms`);
  set("--app-chat-width", CHAT_WIDTH_VALUES[prefs.chatWidth]);
  set("--app-code-font-size", `${prefs.codeFontSize}px`);
  set("--font-sans", prefs.interfaceFont ? `"${prefs.interfaceFont}", ${SANS_FALLBACK}` : "");
  set("--font-mono", prefs.monoFont ? `"${prefs.monoFont}", ${MONO_FALLBACK}` : "");
  set("-webkit-font-smoothing", prefs.fontSmoothing ? "antialiased" : "auto");
  if (prefs.wrapCode) root.dataset.codeWrap = "on";
  else delete root.dataset.codeWrap;

  applyContrast(root, prefs.contrast);
}
