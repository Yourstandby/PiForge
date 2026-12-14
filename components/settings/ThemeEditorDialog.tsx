"use client";

import { useEffect, useState } from "react";
import { X } from "lucide-react";
import { useI18n } from "../I18nProvider";
import {
  SettingsButton,
  SettingsSegmented as Segmented,
  SettingsSectionTitle as SectionTitle,
} from "./SettingsPrimitives";

/** 主题编辑器能改的颜色（都是 piforge-theme@1 允许的变量，见 lib/custom-themes.ts）。 */
export const THEME_EDITOR_ROLES = [
  { name: "--bg", labelKey: "settings.theme.bg" },
  { name: "--bg-panel", labelKey: "settings.theme.panel" },
  { name: "--bg-elevated", labelKey: "settings.theme.card" },
  { name: "--text", labelKey: "settings.theme.text" },
  { name: "--text-muted", labelKey: "settings.theme.textMuted" },
  { name: "--border", labelKey: "settings.theme.border" },
  { name: "--accent", labelKey: "settings.theme.accent" },
  { name: "--accent-contrast", labelKey: "settings.theme.accentContrast" },
  { name: "--accent-soft", labelKey: "settings.theme.accentSoft" },
  { name: "--message-surface", labelKey: "settings.theme.messageSurface" },
  { name: "--code-bg", labelKey: "settings.theme.codeBg" },
  { name: "--sidebar", labelKey: "settings.theme.sidebar" },
] as const;

export interface ThemeSeed {
  label: string;
  light: Record<string, string>;
  dark: Record<string, string>;
}

const HEX = /^#[0-9a-fA-F]{6}$/;

export function ThemeEditorDialog({
  seed,
  onCancel,
  onSave,
}: {
  seed: ThemeSeed;
  onCancel: () => void;
  onSave: (theme: ThemeSeed) => void;
}) {
  const { t } = useI18n();
  const [label, setLabel] = useState(seed.label);
  const [mode, setMode] = useState<"light" | "dark">("light");
  const [colors, setColors] = useState(() => ({ light: { ...seed.light }, dark: { ...seed.dark } }));

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onCancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel]);

  const setColor = (name: string, value: string) =>
    setColors((prev) => ({ ...prev, [mode]: { ...prev[mode], [name]: value } }));

  return (
    <div className="ui-dialog-backdrop" role="presentation" onClick={onCancel}>
      <div
        className="ui-dialog-surface t-modal flex max-h-[min(640px,calc(100vh-4rem))] w-[min(460px,calc(100vw-2rem))] flex-col rounded-[var(--radius-overlay)] p-4"
        role="dialog"
        aria-modal="true"
        aria-label={t("settings.appearance.createTheme")}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-2">
          <SectionTitle>{t("settings.appearance.createTheme")}</SectionTitle>
          <button
            type="button"
            aria-label={t("settings.appearance.cancel")}
            className="settings-reset-button"
            onClick={onCancel}
          >
            <X size={13} aria-hidden="true" />
          </button>
        </div>

        <input
          className="settings-input mt-2 w-full"
          placeholder={t("settings.appearance.themeName")}
          value={label}
          maxLength={48}
          autoFocus
          onChange={(event) => setLabel(event.target.value)}
        />

        <div className="mt-3 flex items-center justify-between gap-2">
          <span className="text-xs text-ink-faint">{t("settings.theme.colors")}</span>
          <Segmented
            value={mode}
            options={[
              { label: t("settings.theme.light"), value: "light" },
              { label: t("settings.theme.dark"), value: "dark" },
            ]}
            onChange={(value) => setMode(value)}
          />
        </div>

        <div className="settings-group mt-2 min-h-0 flex-1 overflow-y-auto">
          {THEME_EDITOR_ROLES.map((role) => (
            <div className="settings-row" key={role.name}>
              <div className="min-w-0">
                <div className="settings-row-label">{t(role.labelKey)}</div>
              </div>
              <div className="settings-row-control flex items-center gap-2">
                <input
                  className="settings-input settings-input--mono w-[92px]"
                  aria-label={t(role.labelKey)}
                  value={colors[mode][role.name] ?? ""}
                  spellCheck={false}
                  onChange={(event) => setColor(role.name, event.target.value)}
                />
                <input
                  type="color"
                  aria-label={t(role.labelKey)}
                  value={HEX.test(colors[mode][role.name] ?? "") ? colors[mode][role.name]! : "#000000"}
                  onChange={(event) => setColor(role.name, event.target.value)}
                />
              </div>
            </div>
          ))}
        </div>

        <div className="mt-3 flex justify-end gap-2">
          <SettingsButton onClick={onCancel}>{t("settings.appearance.cancel")}</SettingsButton>
          <SettingsButton variant="primary" onClick={() => onSave({ label, ...colors })}>
            {t("settings.appearance.saveTheme")}
          </SettingsButton>
        </div>
      </div>
    </div>
  );
}
