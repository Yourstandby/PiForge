"use client";

import { useState } from "react";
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
  parseThemeImport,
  readCustomThemes,
  saveCustomThemes,
  serializeThemeFile,
  upsertCustomTheme,
  type CustomTheme,
} from "@/lib/custom-themes";
import {
  SettingsSectionTitle as SectionTitle,
  SettingsSegmented as Segmented,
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
            <label className="settings-button settings-button--ghost cursor-pointer">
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
                  {custom && (
                    <div className="settings-theme-actions">
                      <button type="button" onClick={() => exportTheme(custom)}>
                        {t("settings.appearance.exportTheme")}
                      </button>
                      <button type="button" onClick={() => removeTheme(custom)}>
                        {t("settings.appearance.deleteTheme")}
                      </button>
                    </div>
                  )}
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
        </div>
      </section>
    </>
  );
}
