"use client";

import { useEffect, useState } from "react";
import { Copy, Download, Paintbrush, Plus, Trash2 } from "lucide-react";
import { useI18n } from "../I18nProvider";
import {
  THEME_OPTIONS,
  applyTheme,
  readStoredTheme,
  saveThemePreference,
  type ThemePreference,
} from "@/lib/theme";
import { UI_SCALE_STORAGE_KEY, applyUiScale, readStoredUiScale } from "@/lib/ui-scale";
import { THEME_STYLES, THEME_STYLE_IDS, type ThemeStyleId } from "@/lib/theme-palettes";
import { applyThemeStyle, readStoredThemeStyle, saveThemeStyle } from "@/lib/theme";
import {
  THEME_FILE_FORMAT,
  parseThemeImport,
  readCustomThemes,
  saveCustomThemes,
  cssColorToHex,
  serializeThemeFile,
  upsertCustomTheme,
  validateThemeFile,
  type CustomTheme,
} from "@/lib/custom-themes";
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

/**
 * 「外观」页（对照 t3 的外观页建的）：
 *   配色模式 = 三张预览卡（跟随系统 / 浅色 / 深色），替掉原先埋在通用页·显示里的下拉；
 *   界面 = 界面缩放 + 语言。
 *
 * 主题命名（t3 的 T3 Code / Grove / Ocean…）还没搬 —— 那要先有"主题包 × 明暗"的
 * 令牌层，现在只有 :root 一套 + :root[data-theme="dark"] 覆盖，见 lib/theme.ts。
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

/** 「创建主题」草稿：只放两个颜色（背景 + 强调），够用且不会做出难看的主题。 */
interface ThemeDraft {
  label: string;
  lightBg: string;
  lightAccent: string;
  darkBg: string;
  darkAccent: string;
}

const DRAFT_COLOR_FIELDS = [
  { key: "lightBg", labelKey: "settings.appearance.lightBg" },
  { key: "lightAccent", labelKey: "settings.appearance.lightAccent" },
  { key: "darkBg", labelKey: "settings.appearance.darkBg" },
  { key: "darkAccent", labelKey: "settings.appearance.darkAccent" },
] as const satisfies ReadonlyArray<{ key: keyof ThemeDraft; labelKey: "settings.appearance.lightBg" | "settings.appearance.lightAccent" | "settings.appearance.darkBg" | "settings.appearance.darkAccent" }>;

const CHAT_WIDTH_LABEL_KEYS: Record<ChatWidth, "settings.appearance.chatWidthComfortable" | "settings.appearance.chatWidthWide" | "settings.appearance.chatWidthFull"> = {
  comfortable: "settings.appearance.chatWidthComfortable",
  wide: "settings.appearance.chatWidthWide",
  full: "settings.appearance.chatWidthFull",
};

function ModeCard({
  mode,
  label,
  active,
  onSelect,
}: {
  mode: ThemePreference;
  label: string;
  active: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={active}
      onClick={onSelect}
      className={`settings-mode-card${active ? " is-active" : ""}`}
    >
      {/* 预览用我们自己的令牌画，不引 t3 的截图资源。 */}
      <span className="settings-mode-preview" data-mode={mode} aria-hidden="true">
        <span className="settings-mode-preview-side" />
        <span className="settings-mode-preview-main" />
      </span>
      <span className="settings-mode-label">{label}</span>
    </button>
  );
}

export function AppearanceSettingsSection() {
  const { t, preference, setPreference } = useI18n();
  const [theme, setTheme] = useState<ThemePreference>(() => readStoredTheme());
  const [scale, setScale] = useState(() => readStoredUiScale());

  const [style, setStyle] = useState<string>(() => readStoredThemeStyle());
  const [customThemes, setCustomThemes] = useState<CustomTheme[]>(() => readCustomThemes());
  const [importError, setImportError] = useState(false);
  const [prefs, setPrefs] = useState<AppearancePrefs>(() => readAppearancePrefs());
  const [draft, setDraft] = useState<ThemeDraft | null>(null);

  const changeStyle = (value: string) => {
    setStyle(value);
    saveThemeStyle(value as ThemeStyleId);
    applyThemeStyle(value);
  };

  /** 主题卡的两个圆：浅色态与深色态各取 bg + accent，和 t3 那两张小球一个意思。 */
  const swatches = (id: string) => {
    const palette =
      id === "default"
        ? null
        : (THEME_STYLES[id as keyof typeof THEME_STYLES] ??
          customThemes.find((theme) => theme.id === id) ??
          null);
    if (!palette) {
      return [
        `radial-gradient(circle at 32% 32%, var(--accent), var(--bg) 70%)`,
        `radial-gradient(circle at 32% 32%, var(--accent), var(--bg-elevated) 70%)`,
      ];
    }
    const light = palette.light["--accent"] ?? palette.light["--bg"];
    const dark = palette.dark["--accent"] ?? palette.dark["--bg"];
    return [
      `radial-gradient(circle at 32% 32%, ${light}, ${palette.light["--bg"] ?? "transparent"} 70%)`,
      `radial-gradient(circle at 32% 32%, ${dark}, ${palette.dark["--bg"] ?? "transparent"} 70%)`,
    ];
  };

  const themeLabel = (id: string) =>
    id === "default"
      ? t("settings.appearance.themeDefault")
      : (THEME_STYLES[id as keyof typeof THEME_STYLES]?.label ??
        customThemes.find((theme) => theme.id === id)?.label ??
        id);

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

  const exportTheme = (theme: CustomTheme) => {
    const blob = new Blob([serializeThemeFile(theme)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${theme.id}.piforge-theme.json`;
    anchor.click();
    URL.revokeObjectURL(url);
  };

  const removeTheme = (theme: CustomTheme) => {
    const next = customThemes.filter((entry) => entry.id !== theme.id);
    setCustomThemes(next);
    saveCustomThemes(next);
    if (style === theme.id) changeStyle("default");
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

  useEffect(() => {
    if (!draft) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setDraft(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [draft]);

  /** 行级「恢复默认」：只在偏离默认值时出现，和 t3 一致。 */
  const resetButton = <K extends keyof AppearancePrefs>(key: K, value: AppearancePrefs[K]) =>
    value === DEFAULT_APPEARANCE_PREFS[key]
      ? undefined
      : {
          label: t("settings.resetToDefault"),
          onClick: () => updatePrefs({ [key]: DEFAULT_APPEARANCE_PREFS[key] } as Partial<AppearancePrefs>),
        };

  const updatePrefs = (patch: Partial<AppearancePrefs>) => {
    const next = { ...prefs, ...patch };
    setPrefs(next);
    saveAppearancePrefs(next);
    applyAppearancePrefs(next);
  };

  /** 以某个主题为底开一份草稿（「创建主题」与卡片上的「复制」共用）。 */
  const openDraft = (baseId: string) => {
    const palette =
      baseId === "default"
        ? null
        : (THEME_STYLES[baseId as keyof typeof THEME_STYLES] ??
          customThemes.find((theme) => theme.id === baseId) ??
          null);
    // 主题包的颜色多是 oklch()，color input 只认 #rrggbb，不转会全黑。
    setDraft({
      label: "",
      lightBg: cssColorToHex(palette?.light["--bg"] ?? "", "#fcfcfa"),
      lightAccent: cssColorToHex(palette?.light["--accent"] ?? "", "#3b82f6"),
      darkBg: cssColorToHex(palette?.dark["--bg"] ?? "", "#14171c"),
      darkAccent: cssColorToHex(palette?.dark["--accent"] ?? "", "#3b82f6"),
    });
  };

  const saveDraft = () => {
    if (!draft) return;
    const id = `custom-${Date.now().toString(36)}`;
    const result = validateThemeFile({
      format: THEME_FILE_FORMAT,
      id,
      label: draft.label.trim() || t("settings.appearance.createTheme"),
      light: { "--bg": draft.lightBg, "--accent": draft.lightAccent },
      dark: { "--bg": draft.darkBg, "--accent": draft.darkAccent },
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

  return (
    <>
      <section className="flex flex-col gap-2">
        <SectionTitle>{t("settings.appearance.mode")}</SectionTitle>
        <div className="settings-mode-grid" role="radiogroup" aria-label={t("settings.appearance.mode")}>
          {THEME_OPTIONS.map((option) => (
            <ModeCard
              key={option.value}
              mode={option.value}
              label={t(option.labelKey)}
              active={theme === option.value}
              onSelect={() => changeTheme(option.value)}
            />
          ))}
        </div>
      </section>

      <section className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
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
          {(["default", ...THEME_STYLE_IDS, ...customThemes.map((theme) => theme.id)] as string[]).map(
            (id) => {
              const [light, dark] = swatches(id);
              const custom = customThemes.find((theme) => theme.id === id);
              return (
                <div key={id} className={`settings-mode-card${style === id ? " is-active" : ""}`}>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={style === id}
                    onClick={() => changeStyle(id)}
                    className="settings-theme-pick"
                  >
                    <span className="settings-theme-swatches" aria-hidden="true">
                      <span style={{ background: light }} />
                      <span style={{ background: dark }} />
                    </span>
                    <span className="settings-mode-label">{themeLabel(id)}</span>
                  </button>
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
            }
          )}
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
        <div className="ui-dialog-backdrop" role="presentation" onClick={() => setDraft(null)}>
          <div
            className="ui-dialog-surface t-modal w-[min(420px,calc(100vw-2rem))] rounded-[var(--radius-overlay)] p-4"
            role="dialog"
            aria-modal="true"
            aria-label={t("settings.appearance.createTheme")}
            onClick={(event) => event.stopPropagation()}
          >
            <SectionTitle>{t("settings.appearance.createTheme")}</SectionTitle>
            <div className="settings-group mt-2">
              <SettingsRow label={t("settings.appearance.themeName")}>
                <input
                  className="settings-input"
                  placeholder={t("settings.appearance.themeName")}
                  value={draft.label}
                  maxLength={48}
                  autoFocus
                  onChange={(event) => setDraft({ ...draft, label: event.target.value })}
                />
              </SettingsRow>
              {DRAFT_COLOR_FIELDS.map((field) => (
                <SettingsRow key={field.key} label={t(field.labelKey)}>
                  <input
                    type="color"
                    aria-label={t(field.labelKey)}
                    value={draft[field.key]}
                    onChange={(event) => setDraft({ ...draft, [field.key]: event.target.value })}
                  />
                </SettingsRow>
              ))}
            </div>
            <div className="mt-3 flex justify-end gap-2">
              <SettingsButton onClick={() => setDraft(null)}>
                {t("settings.appearance.cancel")}
              </SettingsButton>
              <SettingsButton variant="primary" onClick={saveDraft}>
                {t("settings.appearance.saveTheme")}
              </SettingsButton>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
