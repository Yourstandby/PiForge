"use client";

import { useCallback, useEffect, useState } from "react";

import { useI18n } from "./I18nProvider";
import type { GitSyncSnapshot } from "@/lib/git-sync";

/**
 * 浮在对话右上角的仓库小窗（t3 那张悬浮卡的位置）。
 *
 * 只读：分支、与上游的差距、相对上游的增删行数，加两个"打开"动作。
 * 提交 / 推送 / 建 PR 没接 —— 那是写操作，要走授权与二次确认，别藏在一张悬浮卡里。
 *
 * 收起状态记在 localStorage：多数时候你想看的是对话，不想被一块卡片长期占着。
 */
const COLLAPSE_KEY = "pi:repo-widget:collapsed";

export function RepoWidget({ cwd }: { cwd: string | null }) {
  const { t } = useI18n();
  const [sync, setSync] = useState<GitSyncSnapshot | null>(null);
  const [collapsed, setCollapsed] = useState(() => {
    if (typeof window === "undefined") return true;
    return window.localStorage.getItem(COLLAPSE_KEY) !== "open";
  });
  const [editorHint, setEditorHint] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!cwd) return;
    try {
      const response = await fetch(`/api/git/sync?cwd=${encodeURIComponent(cwd)}`, { cache: "no-store" });
      setSync((await response.json()) as GitSyncSnapshot);
    } catch {
      setSync(null);
    }
  }, [cwd]);

  useEffect(() => {
    void load();
  }, [load]);

  const toggle = () => {
    setCollapsed((current) => {
      const next = !current;
      window.localStorage.setItem(COLLAPSE_KEY, next ? "closed" : "open");
      return next;
    });
  };

  const openEditor = useCallback(async () => {
    if (!cwd) return;
    setEditorHint(null);
    try {
      const response = await fetch("/api/git/open-editor", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cwd }),
      });
      const body = (await response.json()) as { ok?: boolean; reason?: string };
      if (body.ok !== true) setEditorHint(body.reason ?? t("pulls.noEditor"));
    } catch {
      setEditorHint(t("pulls.noEditor"));
    }
  }, [cwd, t]);

  if (!sync || (!sync.branch && !sync.origin)) return null;

  const repoName = sync.origin?.replace(/^https:\/\/github\.com\//u, "") ?? null;

  if (collapsed) {
    return (
      <button
        type="button"
        onClick={toggle}
        title={repoName ?? t("repo.title")}
        className="absolute right-3 top-3 z-30 flex items-center gap-1.5 rounded-full border border-[#E7E9EE] bg-white/90 px-2.5 py-1 text-[11px] text-ink-muted shadow-sm backdrop-blur transition-colors hover:text-ink"
      >
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="5.2" cy="3.9" r="1.4" />
          <circle cx="5.2" cy="11.7" r="1.4" />
          <circle cx="11" cy="3.9" r="1.4" />
          <path d="M5.2 5.4v4.9M11 5.4c0 2.2-2.2 2.6-4.6 2.9" />
        </svg>
        <span className="max-w-[8rem] truncate font-mono">{sync.branch ?? "—"}</span>
      </button>
    );
  }

  return (
    <div className="absolute right-3 top-3 z-30 w-[16.5rem] rounded-xl border border-[#E7E9EE] bg-white/95 p-2.5 text-[11.5px] shadow-lg backdrop-blur">
      <div className="mb-1.5 flex items-center gap-1.5">
        <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-ink" title={repoName ?? ""}>
          {repoName ?? t("repo.title")}
        </span>
        <button
          type="button"
          onClick={toggle}
          aria-label={t("repo.collapse")}
          className="shrink-0 rounded p-0.5 text-ink-faint transition-colors hover:bg-[#F1F5FD] hover:text-ink"
        >
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true">
            <path d="M4 8h8" />
          </svg>
        </button>
      </div>

      <button
        type="button"
        onClick={() => void openEditor()}
        className="mb-1 flex w-full items-center gap-1.5 rounded px-1 py-0.5 text-left text-[11.5px] text-ink-muted transition-colors hover:bg-[#F5F9FF] hover:text-ink"
      >
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M6.2 4 3 8l3.2 4M9.8 4 13 8l-3.2 4" />
        </svg>
        {t("pulls.openEditor")}
      </button>
      {editorHint && <p className="mb-1 px-1 text-[10.5px] text-[#B0443C]">{editorHint}</p>}

      <div className="mb-1 flex items-center gap-1.5 border-t border-[#EDF1F7] pt-1.5">
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0 text-ink-faint">
          <circle cx="5" cy="11.4" r="1.5" />
          <circle cx="5" cy="4.4" r="1.5" />
          <circle cx="11.4" cy="4.4" r="1.5" />
          <path d="M5 5.9v3.9M11.4 5.9c0 2.2-2.3 2.6-5 2.8" />
        </svg>
        <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-ink">{sync.branch ?? "—"}</span>
        {(sync.ahead > 0 || sync.behind > 0) && (
          <span className="shrink-0 font-mono text-[10.5px] tabular-nums text-ink-faint">
            ↑{sync.ahead} ↓{sync.behind}
          </span>
        )}
      </div>

      <div className="flex items-center gap-2 px-0.5">
        <span className="shrink-0 font-mono text-[10.5px] tabular-nums">
          <span className="text-[#3E8A63]">+{sync.insertions.toLocaleString()}</span>{" "}
          <span className="text-[#B0443C]">−{sync.deletions.toLocaleString()}</span>
        </span>
        {sync.upstream && (
          <span className="min-w-0 truncate text-[10px] text-ink-faint">vs {sync.upstream}</span>
        )}
      </div>

      {sync.origin && (
        <a
          href={sync.origin}
          target="_blank"
          rel="noreferrer"
          className="mt-1.5 flex items-center gap-1.5 rounded px-1 py-0.5 text-[11.5px] text-accent-strong transition-colors hover:bg-[#F1F5FD]"
        >
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <circle cx="8" cy="8" r="5.2" />
            <path d="M2.9 8h10.2" />
            <path d="M8 2.9c1.9 2 1.9 8.2 0 10.2M8 2.9c-1.9 2-1.9 8.2 0 10.2" />
          </svg>
          {t("pulls.openGithub")}
        </a>
      )}
    </div>
  );
}
