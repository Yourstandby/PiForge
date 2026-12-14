/**
 * 自定义主题：文件格式、校验、持久化。
 *
 * 主题文件（`.piforge-theme.json`，导入时不看后缀只看内容）：
 *   { "format": "piforge-theme@1", "id": "my-night", "label": "My Night",
 *     "light": { "--bg": "#fafafa", "--accent": "oklch(...)" },
 *     "dark":  { "--bg": "#101014", "--accent": "oklch(...)" } }
 *
 * 只认我们自己的 CSS 变量清单（和 lib/theme-palettes.ts 生成出来的键一致），
 * 值只许 hex / rgb / hsl / oklch —— 主题是**用户文件**，不能让它注入任意 CSS。
 * `id` 不许占用保留字：切主题只写 `<html data-style>`，撞名会顶掉内建主题。
 */
import { THEME_STYLES } from "./theme-palettes.ts";
import { convertVscodeTheme, isVscodeThemeFile, stripJsonc } from "./vscode-theme-import.ts";

export const THEME_FILE_FORMAT = "piforge-theme@1";
export const CUSTOM_THEMES_STORAGE_KEY = "pi-theme-custom";

/** 保留 id：明暗偏好词、内建主题包、以及 t3code 的历史别名（导出的文件可能带过来）。 */
export const RESERVED_THEME_IDS: ReadonlySet<string> = new Set([
  "default",
  "system",
  "light",
  "dark",
  ...Object.keys(THEME_STYLES),
  "t3-code",
  "t3-chat-dark",
  "t3-grove",
  "t3-ocean",
  "t3-ember",
  "t3-iris",
]);

/**
 * 允许覆盖的变量 = 主题包会给的那 61 个 + 我们自己的派生令牌（不是 t3 角色）。
 * 少放一个就会在"读回 localStorage 时再校验"那步被静默丢掉，所以这里和 :root 对齐。
 */
const EXTRA_THEME_VARS = [
  "--text-strong",
  "--success",
  "--success-bg",
  "--sidebar-row-hover",
] as const;

const THEME_VAR_NAMES: ReadonlySet<string> = new Set([
  ...Object.keys(THEME_STYLES["t3-chat"].light),
  ...EXTRA_THEME_VARS,
]);

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
const COLOR_PATTERN =
  /^(#[0-9a-fA-F]{3,8}|rgba?\([0-9.,%\s/]+\)|hsla?\([0-9.,%\s/deg]+\)|oklch\([0-9.,%\s/deg]+\))$/;

export interface CustomTheme {
  id: string;
  label: string;
  light: Record<string, string>;
  dark: Record<string, string>;
}

export type ThemeFileResult =
  | { ok: true; theme: CustomTheme }
  | { ok: false; error: string };

/** 区分「没给这一段」和「给了但非法」：前者可以靠另一段镜像，后者必须整个拒绝。 */
type VarsResult = { ok: true; vars?: Record<string, string> } | { ok: false };

function sanitizeVars(raw: unknown): VarsResult {
  if (raw === undefined || raw === null) return { ok: true };
  if (typeof raw !== "object" || Array.isArray(raw)) return { ok: false };
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!THEME_VAR_NAMES.has(name)) return { ok: false };
    if (typeof value !== "string" || !COLOR_PATTERN.test(value.trim())) return { ok: false };
    out[name] = value.trim();
  }
  return { ok: true, vars: out };
}

/** 校验一份主题文件内容（`JSON.parse` 之后再往里走）。 */
export function validateThemeFile(value: unknown): ThemeFileResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, error: "format" };
  }
  const obj = value as Record<string, unknown>;
  if (obj.format !== THEME_FILE_FORMAT) return { ok: false, error: "format" };
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  if (!ID_PATTERN.test(id)) return { ok: false, error: "id" };
  if (RESERVED_THEME_IDS.has(id)) return { ok: false, error: "reserved" };
  const label = typeof obj.label === "string" ? obj.label.trim() : "";
  if (!label || label.length > 48) return { ok: false, error: "label" };
  const light = sanitizeVars(obj.light);
  const dark = sanitizeVars(obj.dark);
  if (!light.ok || !dark.ok) return { ok: false, error: "colors" };
  if (!light.vars && !dark.vars) return { ok: false, error: "colors" };
  // 只给了一份就镜像过去：宁可主题在另一种明暗下不好看，也别一半变量没定义。
  const resolvedLight = light.vars ?? dark.vars!;
  const resolvedDark = dark.vars ?? light.vars!;
  return { ok: true, theme: { id, label, light: resolvedLight, dark: resolvedDark } };
}

export function parseThemeFile(text: string): ThemeFileResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: "json" };
  }
  return validateThemeFile(parsed);
}

/**
 * 设置页「添加主题」的总入口：VS Code 颜色主题（有 `colors` 表）或 `piforge-theme@1` 都认。
 * JSON 解析失败时再试一次去注释/尾逗号的 JSONC —— VS Code 主题文件基本都是 JSONC。
 */
export function parseThemeImport(text: string): ThemeFileResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    try {
      parsed = JSON.parse(stripJsonc(text));
    } catch {
      return { ok: false, error: "json" };
    }
  }
  if (isVscodeThemeFile(parsed)) {
    const theme = convertVscodeTheme(parsed);
    return theme ? { ok: true, theme } : { ok: false, error: "colors" };
  }
  return validateThemeFile(parsed);
}

export function serializeThemeFile(theme: CustomTheme): string {
  return JSON.stringify({ format: THEME_FILE_FORMAT, ...theme }, null, 2);
}

export function readCustomThemes(): CustomTheme[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(CUSTOM_THEMES_STORAGE_KEY);
    if (!raw) return [];
    const list: unknown = JSON.parse(raw);
    if (!Array.isArray(list)) return [];
    return list.flatMap((entry) => {
      const result = validateThemeFile({ ...(entry as object), format: THEME_FILE_FORMAT });
      return result.ok ? [result.theme] : [];
    });
  } catch {
    return [];
  }
}

export function saveCustomThemes(themes: CustomTheme[]): void {
  try {
    window.localStorage.setItem(CUSTOM_THEMES_STORAGE_KEY, JSON.stringify(themes));
  } catch {
    // private mode / restricted storage
  }
}

export function findCustomTheme(id: string): CustomTheme | null {
  return readCustomThemes().find((theme) => theme.id === id) ?? null;
}

/** 导入：id 相同就覆盖（当更新用），否则追加。返回新列表。 */
export function upsertCustomTheme(themes: CustomTheme[], theme: CustomTheme): CustomTheme[] {
  const index = themes.findIndex((entry) => entry.id === theme.id);
  if (index === -1) return [...themes, theme];
  const next = [...themes];
  next[index] = theme;
  return next;
}

/**
 * 把主题里的颜色（hex / rgb() / oklch()）转成 `<input type="color">` 吃得下的 #rrggbb。
 * 主题包的值几乎都是 oklch()，原样塞进 color input 只会得到一块黑。
 */
export function cssColorToHex(value: string, fallback = "#000000"): string {
  const raw = value.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(raw)) return raw.toLowerCase();
  if (/^#[0-9a-fA-F]{3}$/.test(raw)) {
    return `#${raw[1]}${raw[1]}${raw[2]}${raw[2]}${raw[3]}${raw[3]}`.toLowerCase();
  }
  const rgb = raw.match(/^rgba?\(\s*([0-9.]+)[\s,]+([0-9.]+)[\s,]+([0-9.]+)/i);
  if (rgb) return toHex(Number(rgb[1]), Number(rgb[2]), Number(rgb[3]));
  const oklch = raw.match(/^oklch\(\s*([0-9.]+)(%?)[\s,]+([0-9.]+)[\s,]+([0-9.]+)/i);
  if (!oklch) return fallback;
  const lightness = Number(oklch[1]) / (oklch[2] ? 100 : 1);
  const chroma = Number(oklch[3]);
  const hue = (Number(oklch[4]) * Math.PI) / 180;
  const a = chroma * Math.cos(hue);
  const b = chroma * Math.sin(hue);
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const lin = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ].map((v) => {
    const gamma = v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055;
    return Math.min(255, Math.max(0, Math.round(gamma * 255)));
  });
  return toHex(lin[0], lin[1], lin[2]);
}

function toHex(r: number, g: number, b: number): string {
  const part = (n: number) =>
    Math.min(255, Math.max(0, Math.round(Number.isFinite(n) ? n : 0)))
      .toString(16)
      .padStart(2, "0");
  return `#${part(r)}${part(g)}${part(b)}`;
}
