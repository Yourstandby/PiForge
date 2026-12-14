"use client";

import { useEffect, useState } from "react";
import { Copy, Download, Paintbrush, Plus, Trash2 } from "lucide-react";
import { useI18n } from "../I18nProvider";
import {
  THEME_OPTIONS,
  applyTheme,
  readStoredTheme,
  resolveTheme,
  saveThemePreference,
  type ResolvedTheme,
  type ThemePreference,
} from "@/lib/theme";
import { UI_SCALE_STORAGE_KEY, applyUiScale, readStoredUiScale } from "@/lib/ui-scale";
import { THEME_STYLES, THEME_STYLE_IDS, type ThemeStyleId } from "@/lib/theme-palettes";
import { applyThemeStyle, readStoredThemeStyle, saveThemeStyle } from "@/lib/theme";
import {
  THEME_FILE_FORMAT,
  cssColorToHex,
  parseThemeImport,
  readCustomThemes,
  saveCustomThemes,
  serializeThemeFile,
  upsertCustomTheme,
  validateThemeFile,
  type CustomTheme,
} from "@/lib/custom-themes";
import { previewColorsFor, type PreviewMode } from "@/lib/theme-preview";
import {
  CHAT_WIDTH_CHOICES,
  CODE_FONT_SIZE_CHOICES,
  CONTRAST_CHOICES,
  DEFAULT_APPEARANCE_PREFS,
  INTERFACE_FONT_CHOICES,
  MONO_FONT_CHOICES,
  PANEL_ANIM_CHOICES,
  SOLIDITY_CHOICES,
  applyAppearancePrefs,
  readAppearancePrefs,
  saveAppearancePrefs,
  type AppearancePrefs,
  type ChatWidth,
} from "@/lib/appearance-prefs";
import {
  SettingsButton,
  SettingsRow,
  SettingsSectionTitle as SectionTitle,
  SettingsSegmented as Segmented,
  SettingsToggle,
} from "./SettingsPrimitives";
import { ThemePreviewCircle, ThemeWireframe } from "./ThemePreviewParts";
import { THEME_EDITOR_ROLES, ThemeEditorDialog, type ThemeSeed } from "./ThemeEditorDialog";

/**
 * 「外观」页（对照 t3 的外观页）：配色模式线框卡 + 主题库（双球预览、可任意配色）+ 界面 + 字体排版。
 */
const UI_SCALE_OPTIONS: ReadonlyArray<{ labelKey: "settings.uiScale.small" | "settings.uiScale.standard" | "settings.uiScale.large"; value: number }> = [
  { labelKey: "settings.uiScale.small", value: 0.9 },
  { labelKey: "settings.uiScale.standard", value: 1 },
  { labelKey: "settings.uiScale.large", value: 1.1 },
];

const LOCALE_OPTIONS: ReadonlyArray<{ labelKey: "language.system" | "language.chineseSimplified" | "language.english"; value: "system" | "zh-CN" | "en" }> = [
  { labelKey: "language.system", value: "system" },
  { labelKey: "language.chineseSimplified", value: "zh-CN" },
  { labelKey: "language.english", value: "en" },
];

const CHAT_WIDTH_LABEL_KEYS: Record<ChatWidth, "settings.appearance.chatWidthComfortable" | "settings.appearance.chatWidthWide" | "settings.appearance.chatWidthFull"> = {
  comfortable: "settings.appearance.chatWidthComfortable",
  wide: "settings.appearance.chatWidthWide",
  full: "settings.appearance.chatWidthFull",
};

/** 没有主题包时（「默认」主题）的各角色起始色，和 globals.css 的 :root 对齐。 */
const FALLBACK_ROLE_COLORS: Record<PreviewMode, Record<string, string>> = {
  light: {
    "--bg": "#fcfcfa",
    "--bg-panel": "#f5f5f7",
    "--bg-elevated": "#ffffff",
    "--text": "#1f2937",
    "--text-muted": "#6b7280",
    "--border": "#e5e7eb",
    "--accent": "#3b82f6",
    "--accent-contrast": "#ffffff",
    "--accent-soft": "#dbeafe",
    "--message-surface": "#f2f3f6",
    "--code-bg": "#f6f8fa",
    "--sidebar": "#f5f5f7",
  },
  dark: {
    "--bg": "#14171c",
    "--bg-panel": "#1b1e24",
    "--bg-elevated": "#23272e",
    "--text": "#e6e8ec",
    "--text-muted": "#9aa3af",
    "--border": "#2c323b",
    "--accent": "#3b82f6",
    "--accent-contrast": "#ffffff",
    "--accent-soft": "#1e2a44",
    "--message-surface": "#1f232a",
    "--code-bg": "#1a1e24",
    "--sidebar": "#1b1e24",
  },
};

export function AppearanceSettingsSection() {
  const { t, preference, setPreference } = useI18n();
  const [theme, setTheme] = useState<ThemePreference>(() => readStoredTheme());
  const [scale, setScale] = useState(() => readStoredUiScale());
  const [style, setStyle] = useState<string>(() => readStoredThemeStyle());
  const [customThemes, setCustomThemes] = useState<CustomTheme[]>(() => readCustomThemes());
  const [importError, setImportError] = useState(false);
  const [prefs, setPrefs] = useState<AppearancePrefs>(() => readAppearancePrefs());
  const [draft, setDraft] = useState<ThemeSeed | null>(null);

  const resolvedMode = resolveTheme(theme);

  const paletteOf = (id: string) =>
    id === "default"
      ? null
      : (THEME_STYLES[id as keyof typeof THEME_STYLES] ??
        customThemes.find((entry) => entry.id === id) ??
        null);

  const changeStyle = (value: string) => {
    setStyle(value);
    saveThemeStyle(value as ThemeStyleId);
    applyThemeStyle(value);
  };

  const changeTheme = (value: ThemePreference) => {
    setTheme(value);
    saveThemePreference(value);
    applyTheme(value);
  };

  const changeScale = (value: number) => {
    setScale(value);
    applyUiScale(value);
    try {
      window.localStorage.setItem(UI_SCALE_STORAGE_KEY, String(value));
    } catch {
      // private mode / restricted storage
    }
  };

  const updatePrefs = (patch: Partial<AppearancePrefs>) => {
    const next = { ...prefs, ...patch };
    setPrefs(next);
    saveAppearancePrefs(next);
    applyAppearancePrefs(next);
  };

  /** 行级「恢复默认」：只在偏离默认值时出现，和 t3 一致。 */
  const resetButton = <K extends keyof AppearancePrefs>(key: K, value: AppearancePrefs[K]) =>
    value === DEFAULT_APPEARANCE_PREFS[key]
      ? undefined
      : {
          label: t("settings.resetToDefault"),
          onClick: () =>
            updatePrefs({ [key]: DEFAULT_APPEARANCE_PREFS[key] } as Partial<AppearancePrefs>),
        };

  const themeLabel = (id: string) =>
    id === "default"
      ? "T3 Code"
      : (THEME_STYLES[id as keyof typeof THEME_STYLES]?.label ??
        customThemes.find((entry) => entry.id === id)?.label ??
        id);

  const openDraft = (baseId: string) => {
    const palette = paletteOf(baseId);
    const build = (mode: PreviewMode) => {
      const out: Record<string, string> = {};
      for (const role of THEME_EDITOR_ROLES) {
        const raw = palette?.[mode]?.[role.name] ?? "";
        out[role.name] = cssColorToHex(raw, FALLBACK_ROLE_COLORS[mode][role.name] ?? "#888888");
      }
      return out;
    };
    setDraft({ label: "", light: build("light"), dark: build("dark") });
  };

  const saveDraft = (seed: ThemeSeed) => {
    const clean = (colors: Record<string, string>) =>
      Object.fromEntries(Object.entries(colors).filter(([, value]) => /^#[0-9a-fA-F]{6}$/.test(value)));
    const id = `custom-${Date.now().toString(36)}`;
    const result = validateThemeFile({
      format: THEME_FILE_FORMAT,
      id,
      label: seed.label.trim() || t("settings.appearance.createTheme"),
      light: clean(seed.light),
      dark: clean(seed.dark),
    });
    if (!result.ok) {
      setImportError(true);
      return;
    }
    const next = upsertCustomTheme(customThemes, result.theme);
    setCustomThemes(next);
    saveCustomThemes(next);
    setImportError(false);
    setDraft(null);
    changeStyle(result.theme.id);
  };

  const importTheme = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    const result = parseThemeImport(await file.text());
    if (!result.ok) {
      setImportError(true);
      return;
    }
    const next = upsertCustomTheme(customThemes, result.theme);
    setCustomThemes(next);
    saveCustomThemes(next);
    setImportError(false);
    changeStyle(result.theme.id);
  };

  const exportTheme = (entry: CustomTheme) => {
    const blob = new Blob([serializeThemeFile(entry)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${entry.id}.piforge-theme.json`;
    anchor.click();
    URL.revokeObjectURL(url);
  };

  const removeTheme = (entry: CustomTheme) => {
    const next = customThemes.filter((item) => item.id !== entry.id);
    setCustomThemes(next);
    saveCustomThemes(next);
    if (style === entry.id) changeStyle("default");
  };

  useEffect(() => {
    if (!draft) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setDraft(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [draft]);

  const activePalette = paletteOf(style);
  const tileColors = (mode: PreviewMode) => previewColorsFor(activePalette?.[mode], mode);
  const modePanes = (mode: ThemePreference) =>
    mode === "system"
      ? [
          { colors: tileColors("light"), clip: "left" as const },
          { colors: tileColors("dark"), clip: "right" as const },
        ]
      : [{ colors: tileColors(mode) }];

  const themeIds = ["default", ...THEME_STYLE_IDS, ...customThemes.map((entry) => entry.id)];

  return (
    <>
      <section className="flex flex-col gap-2">
        <SectionTitle>{t("settings.appearance.mode")}</SectionTitle>
        <div className="settings-mode-grid" role="radiogroup" aria-label={t("settings.appearance.mode")}>
          {THEME_OPTIONS.map((option) => (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={theme === option.value}
              onClick={() => changeTheme(option.value)}
              className={`settings-mode-card${theme === option.value ? " is-active" : ""}`}
            >
              <ThemeWireframe className="settings-mode-preview" panes={modePanes(option.value)} />
              <span className="settings-mode-label">{t(option.labelKey)}</span>
            </button>
          ))}
        </div>
      </section>

      <section className="flex flex-col gap-2">
        <div className="flex min-h-8 flex-wrap items-center justify-between gap-2">
          <SectionTitle>{t("settings.appearance.theme")}</SectionTitle>
          <div className="flex items-center gap-2">
            {importError && (
              <span className="text-[11px] text-ink-faint">
                {t("settings.appearance.themeImportFailed")}
              </span>
            )}
            <SettingsButton onClick={() => openDraft(style)}>
              <Paintbrush size={12} aria-hidden="true" />
              {t("settings.appearance.createTheme")}
            </SettingsButton>
            <label className="settings-button settings-button--ghost cursor-pointer">
              <Plus size={12} aria-hidden="true" />
              {t("settings.appearance.addTheme")}
              <input
                type="file"
                accept=".json,application/json"
                className="hidden"
                onChange={(event) => void importTheme(event)}
              />
            </label>
          </div>
        </div>
        <div className="settings-mode-grid" role="radiogroup" aria-label={t("settings.appearance.theme")}>
          {themeIds.map((id) => {
            const custom = customThemes.find((entry) => entry.id === id);
            const palette = paletteOf(id);
            const active = style === id;
            return (
              <div key={id} className={`settings-mode-card${active ? " is-active" : ""}`}>
                <div className="settings-theme-pick">
                  <div className="settings-theme-swatches">
                    {(["light", "dark"] as const).map((mode: PreviewMode) => (
                      <button
                        key={mode}
                        type="button"
                        aria-pressed={active && resolvedMode === mode}
                        aria-label={`${themeLabel(id)} · ${t(mode === "light" ? "settings.theme.light" : "settings.theme.dark")}`}
                        title={`${themeLabel(id)} · ${t(mode === "light" ? "settings.theme.light" : "settings.theme.dark")}`}
                        className="settings-preview-pick"
                        onClick={() => {
                          changeStyle(id);
                          changeTheme(mode);
                        }}
                      >
                        <ThemePreviewCircle colors={previewColorsFor(palette?.[mode], mode)} mode={mode} />
                      </button>
                    ))}
                  </div>
                  {/* 主题名用该主题自己的强调色写（浅色看浅色档、深色看深色档）。 */}
                  <button
                    type="button"
                    className="settings-mode-label"
                    onClick={() => changeStyle(id)}
                    style={{
                      color: palette?.[resolvedMode]?.["--accent"] ?? (id === "default" ? "#ec4899" : undefined),
                    }}
                  >
                    {themeLabel(id)}
                  </button>
                </div>
                <div className="settings-theme-actions">
                  <button
                    type="button"
                    aria-label={t("settings.appearance.duplicateTheme")}
                    title={t("settings.appearance.duplicateTheme")}
                    onClick={() => openDraft(id)}
                  >
                    <Copy size={12} aria-hidden="true" />
                  </button>
                  {custom && (
                    <>
                      <button
                        type="button"
                        aria-label={t("settings.appearance.exportTheme")}
                        title={t("settings.appearance.exportTheme")}
                        onClick={() => exportTheme(custom)}
                      >
                        <Download size={12} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        aria-label={t("settings.appearance.deleteTheme")}
                        title={t("settings.appearance.deleteTheme")}
                        onClick={() => removeTheme(custom)}
                      >
                        <Trash2 size={12} aria-hidden="true" />
                      </button>
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </section>

      <section className="flex flex-col gap-2">
        <SectionTitle>{t("settings.appearance.interface")}</SectionTitle>
        <div className="settings-group">
          <div className="settings-row">
            <div className="min-w-0">
              <div className="settings-row-label">{t("settings.uiScale.title")}</div>
              <p className="settings-row-hint">{t("settings.uiScale.hint")}</p>
            </div>
            <div className="settings-row-control">
              <Segmented
                value={String(scale)}
                options={UI_SCALE_OPTIONS.map((option) => ({
                  label: t(option.labelKey),
                  value: String(option.value),
                }))}
                onChange={(value) => changeScale(Number(value))}
              />
            </div>
          </div>
          <div className="settings-row">
            <div className="min-w-0">
              <div className="settings-row-label">{t("language.label")}</div>
            </div>
            <div className="settings-row-control">
              <Segmented
                value={preference}
                options={LOCALE_OPTIONS.map((option) => ({
                  label: t(option.labelKey),
                  value: option.value,
                }))}
                onChange={(value) => setPreference(value)}
              />
            </div>
          </div>
          <SettingsRow
            label={t("settings.appearance.contrast")}
            hint={t("settings.appearance.contrastHint")}
            onReset={resetButton("contrast", prefs.contrast)}
          >
            <Segmented
              value={String(prefs.contrast)}
              options={CONTRAST_CHOICES.map((value) => ({ label: `${value}%`, value: String(value) }))}
              onChange={(value) => updatePrefs({ contrast: Number(value) })}
            />
          </SettingsRow>
          <SettingsRow
            label={t("settings.appearance.solidity")}
            hint={t("settings.appearance.solidityHint")}
            onReset={resetButton("surfaceSolidity", prefs.surfaceSolidity)}
          >
            <Segmented
              value={String(prefs.surfaceSolidity)}
              options={SOLIDITY_CHOICES.map((value) => ({ label: `${value}%`, value: String(value) }))}
              onChange={(value) => updatePrefs({ surfaceSolidity: Number(value) })}
            />
          </SettingsRow>
          <SettingsRow
            label={t("settings.appearance.panelAnim")}
            hint={t("settings.appearance.panelAnimHint")}
            onReset={resetButton("panelAnimMs", prefs.panelAnimMs)}
          >
            <Segmented
              value={String(prefs.panelAnimMs)}
              options={PANEL_ANIM_CHOICES.map((value) => ({
                label: value === 0 ? "0" : `${value}ms`,
                value: String(value),
              }))}
              onChange={(value) => updatePrefs({ panelAnimMs: Number(value) })}
            />
          </SettingsRow>
          <SettingsRow
            label={t("settings.appearance.chatWidth")}
            hint={t("settings.appearance.chatWidthHint")}
            onReset={resetButton("chatWidth", prefs.chatWidth)}
          >
            <Segmented
              value={prefs.chatWidth}
              options={CHAT_WIDTH_CHOICES.map((value) => ({
                label: t(CHAT_WIDTH_LABEL_KEYS[value]),
                value,
              }))}
              onChange={(value) => updatePrefs({ chatWidth: value })}
            />
          </SettingsRow>
        </div>
      </section>

      <section className="flex flex-col gap-2">
        <SectionTitle>{t("settings.appearance.typography")}</SectionTitle>
        <div className="settings-group">
          <SettingsRow
            label={t("settings.typography.interfaceFont")}
            onReset={resetButton("interfaceFont", prefs.interfaceFont)}
          >
            <Segmented
              value={prefs.interfaceFont}
              options={INTERFACE_FONT_CHOICES.map((value) => ({
                label: value || t("settings.typography.systemDefault"),
                value,
              }))}
              onChange={(value) => updatePrefs({ interfaceFont: value })}
            />
          </SettingsRow>
          <SettingsRow
            label={t("settings.typography.monoFont")}
            onReset={resetButton("monoFont", prefs.monoFont)}
          >
            <Segmented
              value={prefs.monoFont}
              options={MONO_FONT_CHOICES.map((value) => ({
                label: value || t("settings.typography.systemDefault"),
                value,
              }))}
              onChange={(value) => updatePrefs({ monoFont: value })}
            />
          </SettingsRow>
          <SettingsRow
            label={t("settings.typography.codeFontSize")}
            onReset={resetButton("codeFontSize", prefs.codeFontSize)}
          >
            <Segmented
              value={String(prefs.codeFontSize)}
              options={CODE_FONT_SIZE_CHOICES.map((value) => ({
                label: `${value}px`,
                value: String(value),
              }))}
              onChange={(value) => updatePrefs({ codeFontSize: Number(value) })}
            />
          </SettingsRow>
          <SettingsRow
            label={t("settings.typography.smoothing")}
            onReset={resetButton("fontSmoothing", prefs.fontSmoothing)}
          >
            <SettingsToggle
              checked={prefs.fontSmoothing}
              label={t("settings.typography.smoothing")}
              onChange={(value) => updatePrefs({ fontSmoothing: value })}
            />
          </SettingsRow>
          <SettingsRow
            label={t("settings.typography.wrapCode")}
            onReset={resetButton("wrapCode", prefs.wrapCode)}
          >
            <SettingsToggle
              checked={prefs.wrapCode}
              label={t("settings.typography.wrapCode")}
              onChange={(value) => updatePrefs({ wrapCode: value })}
            />
          </SettingsRow>
        </div>
      </section>

      {draft && (
        <ThemeEditorDialog seed={draft} onCancel={() => setDraft(null)} onSave={saveDraft} />
      )}
    </>
  );
}
