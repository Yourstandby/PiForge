/**
 * 「更新简述」的读取与判定（数据见 public/release-notes.json，由 scripts/gen-release-notes.mjs 生成）。
 * 卡片只在「已有上次版本记录且与当前版本不同」时弹出：首次安装不打扰。
 */
import type { Locale } from "./i18n/index.ts";

export interface ReleaseNoteSection {
  title: string;
  theme: string;
  items: string[];
}

export interface ReleaseNote {
  version: string;
  en?: ReleaseNoteSection;
  zh?: ReleaseNoteSection;
}

export interface ReleaseNotesPayload {
  versions: ReleaseNote[];
}

/** 上次打开过的版本；与当前版本比较决定是否弹更新卡片。 */
export const SEEN_VERSION_STORAGE_KEY = "pi-seen-version";

export function findReleaseNote(
  payload: ReleaseNotesPayload | null | undefined,
  version: string,
): ReleaseNote | null {
  if (!payload || !Array.isArray(payload.versions)) return null;
  return payload.versions.find((note) => note.version === version) ?? null;
}

export function pickReleaseSection(note: ReleaseNote, locale: Locale): ReleaseNoteSection | null {
  return (locale === "zh-CN" ? note.zh : note.en) ?? note.en ?? note.zh ?? null;
}

/** 只有升级（有旧记录且版本变了）才弹；首次安装或记录缺失不弹。 */
export function shouldAnnounceUpdate(current: string, seen: string | null): boolean {
  return Boolean(current) && Boolean(seen) && seen !== current;
}

export function readSeenVersion(): string | null {
  try {
    return localStorage.getItem(SEEN_VERSION_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function markVersionSeen(version: string): void {
  try {
    localStorage.setItem(SEEN_VERSION_STORAGE_KEY, version);
  } catch {
    // 隐私模式等场景写不进去，下次再弹即可
  }
}

let pending: Promise<ReleaseNotesPayload | null> | null = null;

/** 读取 public/release-notes.json；成功后缓存，失败后可重试。 */
export function loadReleaseNotes(): Promise<ReleaseNotesPayload | null> {
  if (pending) return pending;
  pending = fetch("/release-notes.json", { cache: "no-store" })
    .then((res) => (res.ok ? (res.json() as Promise<ReleaseNotesPayload>) : null))
    .catch(() => null)
    .then((payload) => {
      if (!payload) pending = null;
      return payload;
    });
  return pending;
}
