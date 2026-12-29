"use client";

import { useEffect, useState } from "react";
import { X } from "lucide-react";
import { useI18n } from "./I18nProvider";
import {
  findReleaseNote,
  loadReleaseNotes,
  markVersionSeen,
  pickReleaseSection,
  readSeenVersion,
  shouldAnnounceUpdate,
  type ReleaseNoteSection,
} from "@/lib/release-notes";
import "./release-notes.css";

const APP_VERSION = process.env.NEXT_PUBLIC_APP_VERSION ?? "";

/** 升级后的更新卡片：只在「上次记录的版本 ≠ 当前版本」时出现，首次安装不打扰。 */
export function ReleaseNotesCard() {
  const { t, locale } = useI18n();
  const [shown, setShown] = useState<{ version: string; section: ReleaseNoteSection } | null>(null);

  useEffect(() => {
    if (!APP_VERSION) return;
    const seen = readSeenVersion();
    if (!shouldAnnounceUpdate(APP_VERSION, seen)) {
      if (!seen) markVersionSeen(APP_VERSION);
      return;
    }
    let alive = true;
    void loadReleaseNotes().then((payload) => {
      if (!alive) return;
      const note = findReleaseNote(payload, APP_VERSION);
      const section = note ? pickReleaseSection(note, locale) : null;
      // 简述没拿到就留到下次启动再弹，避免空卡片或永远看不到
      if (section) setShown({ version: APP_VERSION, section });
    });
    return () => {
      alive = false;
    };
  }, [locale]);

  if (!shown) return null;

  const dismiss = () => {
    markVersionSeen(shown.version);
    setShown(null);
  };
  const openAbout = () => {
    markVersionSeen(shown.version);
    setShown(null);
    window.dispatchEvent(new CustomEvent("piforge:open-settings", { detail: { tab: "about" } }));
  };

  return (
    <aside
      className="release-notes-card"
      role="status"
      aria-live="polite"
      aria-label={t("releaseNotes.cardLabel")}
    >
      <header className="release-notes-card-head">
        <span className="release-notes-badge">
          {t("releaseNotes.cardBadge", { version: shown.version })}
        </span>
        <button
          type="button"
          className="release-notes-close"
          aria-label={t("settings.about.close")}
          title={t("settings.about.close")}
          onClick={dismiss}
        >
          <X size={14} strokeWidth={1.75} aria-hidden="true" />
        </button>
      </header>
      <h3 className="release-notes-title">{shown.section.title}</h3>
      {shown.section.theme && <p className="release-notes-theme">{shown.section.theme}</p>}
      <ul className="release-notes-items">
        {shown.section.items.map((item, index) => (
          <li key={index}>{item}</li>
        ))}
      </ul>
      <footer className="release-notes-card-foot">
        <button type="button" className="release-notes-btn release-notes-btn-ghost" onClick={dismiss}>
          {t("releaseNotes.dismiss")}
        </button>
        <button type="button" className="release-notes-btn release-notes-btn-primary" onClick={openAbout}>
          {t("releaseNotes.viewInAbout")}
        </button>
      </footer>
    </aside>
  );
}
