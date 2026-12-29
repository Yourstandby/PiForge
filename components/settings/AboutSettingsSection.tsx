"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
import { ChevronRight, Search, X } from "lucide-react";
import { useI18n } from "../I18nProvider";
import {
  SettingsButton,
  SettingsRow,
  SettingsSectionTitle as SectionTitle,
} from "./SettingsPrimitives";
import "./about-settings.css";
import "../release-notes.css";
import {
  findReleaseNote,
  loadReleaseNotes,
  pickReleaseSection,
  type ReleaseNoteSection,
} from "@/lib/release-notes";

type ThirdPartyPackage = {
  name: string;
  version: string;
  license: string;
  repository?: string;
  licenseText?: string;
};

type LicensesPayload = { packages: ThirdPartyPackage[] };

const APP_VERSION = process.env.NEXT_PUBLIC_APP_VERSION ?? "";

/** 设置 › 关于：版本 + 隐私政策 + 开源许可。 */
export function AboutSettingsSection() {
  const { t } = useI18n();
  const [dialog, setDialog] = useState<"privacy" | "licenses" | "releaseNotes" | null>(null);

  return (
    <>
      <SectionTitle>{t("settings.about.app")}</SectionTitle>
      <div className="settings-group">
        <SettingsRow label={t("settings.about.version")}>
          <span className="about-version">{APP_VERSION || "—"}</span>
        </SettingsRow>
        <SettingsRow
          label={t("settings.about.releaseNotes")}
          hint={t("settings.about.releaseNotesHint")}
        >
          <SettingsButton onClick={() => setDialog("releaseNotes")}>
            {t("settings.about.read")}
          </SettingsButton>
        </SettingsRow>
      </div>

      <SectionTitle>{t("settings.about.legal")}</SectionTitle>
      <div className="settings-group">
        <SettingsRow label={t("settings.about.privacy")} hint={t("settings.about.privacyHint")}>
          <SettingsButton onClick={() => setDialog("privacy")}>
            {t("settings.about.read")}
          </SettingsButton>
        </SettingsRow>
        <SettingsRow label={t("settings.about.licenses")} hint={t("settings.about.licensesHint")}>
          <SettingsButton onClick={() => setDialog("licenses")}>
            {t("settings.about.browseLicenses")}
          </SettingsButton>
        </SettingsRow>
      </div>

      {dialog === "privacy" && (
        <AboutDialog title={t("settings.about.privacy")} onClose={() => setDialog(null)}>
          <p className="about-paragraph">{t("settings.about.privacyBody")}</p>
        </AboutDialog>
      )}
      {dialog === "licenses" && <LicensesDialog onClose={() => setDialog(null)} />}
      {dialog === "releaseNotes" && <ReleaseNotesDialog onClose={() => setDialog(null)} />}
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
        className="about-dialog ui-dialog-surface t-modal"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={(event) => event.stopPropagation()}
      >
        <header className="about-dialog-head">
          <h3 className="about-dialog-title">{title}</h3>
          <button
            type="button"
            className="about-dialog-close"
            aria-label={t("settings.about.close")}
            title={t("settings.about.close")}
            onClick={onClose}
          >
            <X size={14} strokeWidth={1.75} aria-hidden="true" />
          </button>
        </header>
        <div className="about-dialog-body">{children}</div>
      </div>
    </div>
  );
}

function LicensesDialog({ onClose }: { onClose: () => void }) {
  const { t } = useI18n();
  const [packages, setPackages] = useState<ThirdPartyPackage[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [query, setQuery] = useState("");
  useEscapeToClose(onClose);

  useEffect(() => {
    let alive = true;
    setFailed(false);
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
  }, [attempt]);

  const shown = useMemo(() => {
    if (!packages) return [];
    const needle = query.trim().toLowerCase();
    return needle ? packages.filter((item) => item.name.toLowerCase().includes(needle)) : packages;
  }, [packages, query]);

  const total = packages?.length ?? 0;
  const filtering = query.trim().length > 0;

  return (
    <AboutDialog title={t("settings.about.licenses")} onClose={onClose}>
      <div className="about-licenses-toolbar">
        <label className="about-search">
          <Search size={13} strokeWidth={1.75} aria-hidden="true" className="about-search-icon" />
          <input
            className="settings-input about-search-input"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t("settings.about.searchPackages")}
            aria-label={t("settings.about.searchPackages")}
          />
        </label>
        <span className="about-licenses-count" aria-live="polite">
          {filtering
            ? t("settings.about.packagesFiltered", {
                shown: String(shown.length),
                total: String(total),
              })
            : t("settings.about.packagesCount", { count: String(total) })}
        </span>
      </div>

      {failed ? (
        <div className="about-empty">
          <p>{t("settings.about.licensesFailed")}</p>
          <SettingsButton onClick={() => setAttempt((value) => value + 1)}>
            {t("settings.about.retry")}
          </SettingsButton>
        </div>
      ) : !packages ? (
        <ul className="about-licenses" aria-busy="true" aria-label={t("settings.about.licensesLoading")}>
          {[0, 1, 2, 3, 4].map((row) => (
            <li key={row} className="about-license about-license-skeleton" />
          ))}
        </ul>
      ) : shown.length === 0 ? (
        <div className="about-empty">
          <p>{t("settings.about.packagesEmpty", { query: query.trim() })}</p>
          <SettingsButton onClick={() => setQuery("")}>{t("settings.about.clearSearch")}</SettingsButton>
        </div>
      ) : (
        <ul className="about-licenses">
          {shown.map((item) => (
            <li key={item.name + "@" + item.version}>
              <details className="about-license">
                <summary className="about-license-summary">
                  <ChevronRight
                    className="about-license-chevron"
                    size={12}
                    strokeWidth={2}
                    aria-hidden="true"
                  />
                  <span className="about-license-name">{item.name}</span>
                  <span className="about-license-version">{item.version}</span>
                  <span className="about-license-badge">{item.license}</span>
                </summary>
                <div className="about-license-detail">
                  {item.repository && (
                    <a className="about-license-link" href={item.repository} target="_blank" rel="noreferrer">
                      {item.repository.replace(/^https?:\/\//, "")}
                    </a>
                  )}
                  {item.licenseText ? (
                    <pre className="about-license-text">{item.licenseText}</pre>
                  ) : (
                    <p className="about-license-missing">{t("settings.about.noLicenseText")}</p>
                  )}
                </div>
              </details>
            </li>
          ))}
        </ul>
      )}
    </AboutDialog>
  );
}

function ReleaseNotesDialog({ onClose }: { onClose: () => void }) {
  const { t, locale } = useI18n();
  const [state, setState] = useState<
    | { status: "loading" }
    | { status: "failed" }
    | { status: "empty" }
    | { status: "ready"; section: ReleaseNoteSection }
  >({ status: "loading" });

  useEffect(() => {
    let alive = true;
    void loadReleaseNotes().then((payload) => {
      if (!alive) return;
      if (!payload) {
        setState({ status: "failed" });
        return;
      }
      const note = findReleaseNote(payload, APP_VERSION);
      const section = note ? pickReleaseSection(note, locale) : null;
      setState(section ? { status: "ready", section } : { status: "empty" });
    });
    return () => {
      alive = false;
    };
  }, [locale]);

  return (
    <AboutDialog title={t("settings.about.releaseNotes")} onClose={onClose}>
      <div className="release-notes-dialog-body">
        {state.status === "loading" && (
          <p className="about-paragraph">{t("releaseNotes.loading")}</p>
        )}
        {state.status === "failed" && (
          <p className="about-paragraph">{t("releaseNotes.loadFailed")}</p>
        )}
        {state.status === "empty" && <p className="about-paragraph">{t("releaseNotes.empty")}</p>}
        {state.status === "ready" && (
          <>
            <span className="release-notes-badge">v{APP_VERSION}</span>
            <h4 className="release-notes-title">{state.section.title}</h4>
            {state.section.theme && <p className="release-notes-theme">{state.section.theme}</p>}
            <ul className="release-notes-items">
              {state.section.items.map((item, index) => (
                <li key={index}>{item}</li>
              ))}
            </ul>
          </>
        )}
      </div>
    </AboutDialog>
  );
}
