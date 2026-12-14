"use client";

import { useCallback, useEffect, useState } from "react";

import { useI18n } from "./I18nProvider";
import type { GitSyncSnapshot } from "@/lib/git-sync";
import type { PullRow, PullState } from "@/lib/github/pulls";

/**
 * GitHub PR 面板：只读，随时扫一眼"我开的 PR 现在什么状态"。
 *
 * 数据只走 `/api/github/pulls`（服务端读 GITHUB_TOKEN）；这里不碰 token、不写任何东西——
 * 评论/改状态那条链路有自己的授权台账，别从 UI 绕过它。
 *
 * 配色和状态 chip 沿用 t3 的语义：open 绿 / draft 灰蓝 / merged 紫 / closed 红，
 * 明暗两档 light-dark，跟着 <html> 的 color-scheme 走。
 */
const STATE_COLORS: Record<PullState, readonly [light: string, dark: string]> = {
  open: ["#199f43", "#5ecc71"],
  draft: ["#84848a", "#adadb1"],
  merged: ["#a631be", "#d568ea"],
  closed: ["#d52c36", "#ff6762"],
};

function stateColor(state: PullState): string {
  const [light, dark] = STATE_COLORS[state];
  return `light-dark(${light}, ${dark})`;
}

/** 一个 PR 的状态记号：合并箭头（merged）/ 已关（叉）/ 草稿（虚线）/ 打开（实心圆）。 */
function StateGlyph({ state }: { state: PullState }) {
  return (
    <svg width={14} height={14} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0">
      {state === "merged" ? (
        <>
          <circle cx="4" cy="3.6" r="1.6" />
          <circle cx="4" cy="12.4" r="1.6" />
          <path d="M4 5.2v5.6" />
          <path d="M9.4 8h2.6M10.6 6.4 12.6 8l-2 1.6" />
        </>
      ) : state === "closed" ? (
        <>
          <circle cx="8" cy="8" r="5.4" />
          <path d="M6 6l4 4M10 6l-4 4" />
        </>
      ) : state === "draft" ? (
        <>
          <circle cx="8" cy="8" r="5.4" strokeDasharray="3 2.4" />
          <circle cx="8" cy="8" r="1.4" fill="currentColor" stroke="none" />
        </>
      ) : (
        <>
          <circle cx="8" cy="8" r="5.4" />
          <circle cx="8" cy="8" r="2.2" fill="currentColor" stroke="none" />
        </>
      )}
    </svg>
  );
}

function relativeTime(iso: string, locale: "zh" | "en"): string {
  const stamp = Date.parse(iso);
  if (Number.isNaN(stamp)) return "";
  const diff = Date.now() - stamp;
  const minutes = Math.round(diff / 60000);
  if (minutes < 1) return locale === "en" ? "just now" : "刚刚";
  if (minutes < 60) return locale === "en" ? `${minutes}m ago` : `${minutes} 分钟前`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return locale === "en" ? `${hours}h ago` : `${hours} 小时前`;
  const days = Math.round(hours / 24);
  return locale === "en" ? `${days}d ago` : `${days} 天前`;
}

interface Meta {
  ok: boolean;
  repo: string | null;
  hasToken?: boolean;
  pulls: PullRow[];
  reason?: string;
}

export function PullRequestsPanel({ cwd, active = true }: { cwd: string | null; active?: boolean }) {
  const { t, locale } = useI18n();
  const [meta, setMeta] = useState<Meta | null>(null);
  const [sync, setSync] = useState<GitSyncSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshedAt, setRefreshedAt] = useState<number | null>(null);
  const [editorHint, setEditorHint] = useState<string | null>(null);

  /** 仓库卡：分支 / 上游差距 / 增删行数。只读，和 PR 列表各拉各的（一个失败不影响另一个）。 */
  const loadSync = useCallback(async () => {
    if (!cwd) return;
    try {
      const response = await fetch(`/api/git/sync?cwd=${encodeURIComponent(cwd)}`, { cache: "no-store" });
      setSync((await response.json()) as GitSyncSnapshot);
    } catch {
      setSync(null);
    }
  }, [cwd]);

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

  const load = useCallback(async () => {
    if (!cwd) return;
    setLoading(true);
    try {
      const response = await fetch(`/api/github/pulls?cwd=${encodeURIComponent(cwd)}`, { cache: "no-store" });
      const body = (await response.json()) as Meta;
      setMeta(body);
      setRefreshedAt(Date.now());
    } catch {
      setMeta({ ok: false, repo: null, pulls: [], reason: t("pulls.loadFailed") });
    } finally {
      setLoading(false);
    }
  }, [cwd, t]);

  useEffect(() => {
    if (!active) return;
    void load();
    void loadSync();
  }, [active, load, loadSync]);

  /**
   * 只在面板可见时轮询：没 token 的话 GitHub 只给 60 次/小时，
   * 所以没有 token 时退到 5 分钟一次，别把额度烧在"看不见的刷新"上。
   */
  useEffect(() => {
    if (!active) return;
    const interval = meta?.hasToken === false ? 300_000 : 60_000;
    const timer = window.setInterval(() => void load(), interval);
    return () => window.clearInterval(timer);
  }, [active, load, meta?.hasToken]);

  const stateLabel = (state: PullState) => t(`pulls.state.${state}` as Parameters<typeof t>[0]);
  const zh = locale !== "en";
  const repoUrl = meta?.repo ? `https://github.com/${meta.repo}` : null;

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* 仓库卡：分支 + 与上游的差距 + 增删行数 + 打开动作（t3 的 Git 面板同一块信息）。 */}
      {sync && (
        <div className="flex flex-col gap-1.5 border-b border-[#EDF1F7] px-3 py-2">
          <div className="flex items-center gap-2">
            <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-ink">{sync.branch ?? "—"}</span>
            {(sync.ahead > 0 || sync.behind > 0) && (
              <span className="shrink-0 font-mono text-[10.5px] tabular-nums text-ink-faint" title={sync.upstream ?? ""}>
                ↑{sync.ahead} ↓{sync.behind}
              </span>
            )}
          </div>
          <div className="flex items-center gap-2 font-mono text-[10.5px] tabular-nums">
            <span className="shrink-0">
              <span className="text-[#3E8A63]">+{sync.insertions.toLocaleString()}</span>{" "}
              <span className="text-[#B0443C]">−{sync.deletions.toLocaleString()}</span>
            </span>
            {sync.upstream && <span className="min-w-0 truncate text-ink-faint">vs {sync.upstream}</span>}
          </div>
          <div className="flex flex-wrap items-center gap-1">
            {repoUrl && (
              <a
                href={repoUrl}
                target="_blank"
                rel="noreferrer"
                className="rounded px-1.5 py-0.5 text-[11px] text-accent-strong transition-colors hover:bg-[#F1F5FD]"
              >
                {t("pulls.openGithub")}
              </a>
            )}
            <button
              type="button"
              onClick={() => void openEditor()}
              className="rounded px-1.5 py-0.5 text-[11px] text-ink-muted transition-colors hover:bg-[#F1F5FD] hover:text-ink"
            >
              {t("pulls.openEditor")}
            </button>
            {editorHint && <span className="text-[10.5px] text-[#B0443C]">{editorHint}</span>}
          </div>
        </div>
      )}

      <header className="flex items-center gap-2 border-b border-[#EDF1F7] px-3 py-2">
        <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-ink">
          {meta?.repo ?? t("pulls.title")}
        </span>
        {meta?.hasToken === false && (
          <span className="shrink-0 rounded bg-[#FFF9EE] px-1.5 py-0.5 text-[10px] text-[#9A6B1F]" title={t("pulls.noTokenHint")}>
            {t("pulls.noToken")}
          </span>
        )}
        <button
          type="button"
          onClick={() => void load()}
          disabled={loading || !cwd}
          className="shrink-0 rounded px-1.5 py-0.5 text-[11px] text-ink-muted transition-colors hover:bg-[#F1F5FD] hover:text-ink disabled:opacity-40"
        >
          {loading ? t("pulls.loading") : t("pulls.refresh")}
        </button>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto px-1.5 py-1.5">
        {meta === null ? (
          <p className="px-2 py-6 text-center text-[12px] text-ink-faint">{t("pulls.loading")}</p>
        ) : !meta.ok ? (
          <p className="px-2 py-6 text-center text-[12px] text-ink-faint">{meta.reason ?? t("pulls.loadFailed")}</p>
        ) : meta.pulls.length === 0 ? (
          <p className="px-2 py-6 text-center text-[12px] text-ink-faint">{t("pulls.empty")}</p>
        ) : (
          <ul className="flex flex-col gap-0.5">
            {meta.pulls.map((pull) => {
              const color = stateColor(pull.state);
              return (
                <li key={pull.number}>
                  <a
                    href={pull.url}
                    target="_blank"
                    rel="noreferrer"
                    className="flex flex-col gap-0.5 rounded-md px-2 py-1.5 transition-colors hover:bg-[#F5F9FF]"
                    title={pull.title}
                  >
                    <span className="flex items-center gap-1.5">
                      <span style={{ color }} title={stateLabel(pull.state)}>
                        <StateGlyph state={pull.state} />
                      </span>
                      <span className="shrink-0 font-mono text-[11px] text-ink-faint">#{pull.number}</span>
                      <span className="min-w-0 flex-1 truncate text-[12.5px] text-ink">{pull.title}</span>
                    </span>
                    <span className="flex items-center gap-1.5 pl-[22px] text-[10.5px] text-ink-faint">
                      <span style={{ color }}>{stateLabel(pull.state)}</span>
                      {pull.branch && <span className="truncate font-mono">{pull.branch}</span>}
                      {pull.author && <span>· {pull.author}</span>}
                      {pull.comments > 0 && <span>· {t("pulls.comments", { count: pull.comments })}</span>}
                      {pull.updatedAt && <span className="ml-auto shrink-0">{relativeTime(pull.updatedAt, zh ? "zh" : "en")}</span>}
                    </span>
                  </a>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {refreshedAt !== null && (
        <footer className="border-t border-[#EDF1F7] px-3 py-1 text-[10px] text-ink-faint">
          {t("pulls.footer", { count: meta?.pulls.length ?? 0 })}
        </footer>
      )}
    </div>
  );
}
