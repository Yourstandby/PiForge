"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
import { X } from "lucide-react";
import { useI18n } from "../I18nProvider";
import "./about-settings.css";
import {
  SettingsButton,
  SettingsRow,
  SettingsSectionTitle as SectionTitle,
} from "./SettingsPrimitives";

type ThirdPartyLicense = {
  name: string;
  version: string;
  license: string;
  repository?: string;
  licenseText?: string;
};
type LicensesPayload = { packages: ThirdPartyLicense[] };

const APP_VERSION = process.env.NEXT_PUBLIC_APP_VERSION ?? "";

/** 设置 › 关于：应用版本 + 法律信息（隐私政策 / 开源许可）。 */
export function AboutSettingsSection() {
  const { t } = useI18n();
  const [dialog, setDialog] = useState<"privacy" | "licenses" | null>(null);

  return (
    <>
      <SectionTitle>{t("settings.about.app")}</SectionTitle>
      <div className="settings-group">
        <SettingsRow label={t("settings.about.version")} hint={t("settings.about.versionHint")}>
          <span className="settings-about-version">{APP_VERSION || "—"}</span>
        </SettingsRow>
      </div>

      <SectionTitle>{t("settings.about.legal")}</SectionTitle>
      <div className="settings-group">
        <SettingsRow label={t("settings.about.privacy")} hint={t("settings.about.privacyHint")}>
          <SettingsButton onClick={() => setDialog("privacy")}>
            {t("settings.about.viewPolicy")}
          </SettingsButton>
        </SettingsRow>
        <SettingsRow label={t("settings.about.licenses")} hint={t("settings.about.licensesHint")}>
          <SettingsButton onClick={() => setDialog("licenses")}>
            {t("settings.about.viewLicenses")}
          </SettingsButton>
        </SettingsRow>
      </div>

      {dialog === "privacy" && (
        <AboutDialog title={t("settings.about.privacy")} onClose={() => setDialog(null)}>
          <p className="settings-about-text">{t("settings.about.privacyBody")}</p>
        </AboutDialog>
      )}
      {dialog === "licenses" && <LicensesDialog onClose={() => setDialog(null)} />}
    </>
  );
}

function useEscapeToClose(onClose: () => void) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
}

function AboutDialog({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const { t } = useI18n();
  useEscapeToClose(onClose);
  return (
    <div className="ui-dialog-backdrop" role="presentation" onClick={onClose}>
      <div
        className="ui-dialog-surface t-modal flex max-h-[min(640px,calc(100vh-4rem))] w-[min(520px,calc(100vw-2rem))] flex-col rounded-[var(--radius-overlay)] p-4"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-medium">{title}</h3>
          <button
            type="button"
            className="settings-reset-button"
            aria-label={t("settings.about.close")}
            title={t("settings.about.close")}
            onClick={onClose}
          >
            <X size={14} strokeWidth={1.75} aria-hidden="true" />
          </button>
        </div>
        <div className="mt-3 min-h-0 flex-1 overflow-auto">{children}</div>
      </div>
    </div>
  );
}

function LicensesDialog({ onClose }: { onClose: () => void }) {
  const { t } = useI18n();
  const [packages, setPackages] = useState<ThirdPartyLicense[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [query, setQuery] = useState("");
  useEscapeToClose(onClose);

  useEffect(() => {
    let alive = true;
    fetch("/third-party-licenses.json", { cache: "no-store" })
      .then((res) =>
        res.ok ? (res.json() as Promise<LicensesPayload>) : Promise.reject(new Error(String(res.status)))
      )
      .then((data) => {
        if (alive) setPackages(Array.isArray(data.packages) ? data.packages : []);
      })
      .catch(() => {
        if (alive) setFailed(true);
      });
    return () => {
      alive = false;
    };
  }, []);

  const shown = useMemo(() => {
    if (!packages) return [];
    const needle = query.trim().toLowerCase();
    return needle ? packages.filter((item) => item.name.toLowerCase().includes(needle)) : packages;
  }, [packages, query]);

  return (
    <div className="ui-dialog-backdrop" role="presentation" onClick={onClose}>
      <div
        className="ui-dialog-surface t-modal flex max-h-[min(640px,calc(100vh-4rem))] w-[min(560px,calc(100vw-2rem))] flex-col rounded-[var(--radius-overlay)] p-4"
        role="dialog"
        aria-modal="true"
        aria-label={t("settings.about.licenses")}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-medium">{t("settings.about.licenses")}</h3>
          <button
            type="button"
            className="settings-reset-button"
            aria-label={t("settings.about.close")}
            title={t("settings.about.close")}
            onClick={onClose}
          >
            <X size={14} strokeWidth={1.75} aria-hidden="true" />
          </button>
        </div>
        <p className="settings-row-hint mt-1">{t("settings.about.licensesHint")}</p>
        {packages && packages.length > 0 && (
          <div className="mt-2 flex items-center gap-2">
            <input
              className="settings-input w-full"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t("settings.about.licensesSearch")}
              aria-label={t("settings.about.licensesSearch")}
            />
            <span className="shrink-0 text-xs text-ink-faint">
              {t("settings.about.licensesCount", { count: String(shown.length) })}
            </span>
          </div>
        )}
        <div className="mt-2 min-h-0 flex-1 overflow-auto">
          {failed ? (
            <p className="settings-row-hint">{t("settings.about.licensesFailed")}</p>
          ) : !packages ? (
            <p className="settings-row-hint">{t("settings.about.licensesLoading")}</p>
          ) : (
            <ul className="settings-about-licenses">
              {shown.map((item) => (
                <li key={item.name + "@" + item.version} className="settings-about-license">
                  <details className="settings-about-license-details">
                    <summary className="settings-about-license-summary">
                      <span className="settings-about-license-name">
                        {item.repository ? (
                          <a href={item.repository} target="_blank" rel="noreferrer">
                            {item.name}
                          </a>
                        ) : (
                          item.name
                        )}
                        <span className="text-ink-faint"> {item.version}</span>
                      </span>
                      <span className="settings-about-license-id">{item.license}</span>
                    </summary>
                    {item.licenseText ? (
                      <pre className="settings-about-license-text">{item.licenseText}</pre>
                    ) : (
                      <p className="settings-row-hint">{t("settings.about.licensesNoText")}</p>
                    )}
                  </details>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
