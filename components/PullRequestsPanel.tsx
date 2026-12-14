"use client";

import { useCallback, useEffect, useState } from "react";

import { useI18n } from "./I18nProvider";
import { GitHubIcon } from "./GitHubIcon";
import { PanelDetail, PanelHeader, PanelRow } from "./Panel";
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
    <div className="flex h-full min-h-0 flex-col px-1.5 pt-1.5">
      {/* 与小窗同一套度量：行高 28、图标列 16、12/11/10 三级字，分隔靠留白不画横线。 */}
      {sync && (
        <div className="flex flex-col">
          <PanelRow
            trailing={
              sync.ahead > 0 || sync.behind > 0 ? (
                <span className="font-mono tabular-nums" title={sync.upstream ?? ""}>
                  ↑{sync.ahead} ↓{sync.behind}
                </span>
              ) : undefined
            }
          >
            <span className="font-mono text-[11px]">{sync.branch ?? "—"}</span>
          </PanelRow>
          <PanelDetail>
            <span className="font-mono tabular-nums">
              <span className="text-[#3E8A63]">+{sync.insertions.toLocaleString()}</span>{" "}
              <span className="text-[#B0443C]">−{sync.deletions.toLocaleString()}</span>
              {sync.upstream && <span> vs {sync.upstream}</span>}
            </span>
          </PanelDetail>
          {repoUrl && (
            <PanelRow href={repoUrl} icon={<GitHubIcon size={12} />}>
              {t("pulls.openGithub")}
            </PanelRow>
          )}
        </div>
      )}

      <PanelHeader
        trailing={
          <>
            {meta?.hasToken === false && (
              <span
                className="shrink-0 rounded bg-[#FFF9EE] px-1.5 py-0.5 text-[10px] text-[#9A6B1F]"
                title={t("pulls.noTokenHint")}
              >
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
          </>
        }
      >
        {meta?.repo ?? t("pulls.title")}
      </PanelHeader>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {meta === null ? (
          <p className="px-2 py-6 text-center text-[12px] text-ink-faint">{t("pulls.loading")}</p>
        ) : !meta.ok ? (
          <p className="px-2 py-6 text-center text-[12px] text-ink-faint">{meta.reason ?? t("pulls.loadFailed")}</p>
        ) : meta.pulls.length === 0 ? (
          <p className="px-2 py-6 text-center text-[12px] text-ink-faint">{t("pulls.empty")}</p>
        ) : (
          <div className="flex flex-col gap-0.5">
            {meta.pulls.map((pull) => {
              const color = stateColor(pull.state);
              return (
                <div key={pull.number}>
                  <PanelRow
                    href={pull.url}
                    title={pull.title}
                    icon={
                      <span style={{ color }}>
                        <StateGlyph state={pull.state} />
                      </span>
                    }
                    trailing={pull.updatedAt ? relativeTime(pull.updatedAt, zh ? "zh" : "en") : undefined}
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span className="shrink-0 font-mono text-[11px] text-ink-faint">#{pull.number}</span>
                      <span className="min-w-0 truncate">{pull.title}</span>
                    </span>
                  </PanelRow>
                  <PanelDetail>
                    <span className="flex items-center gap-1.5">
                      <span style={{ color }}>{stateLabel(pull.state)}</span>
                      {pull.branch && <span className="truncate font-mono">{pull.branch}</span>}
                      {pull.author && <span>· {pull.author}</span>}
                      {pull.comments > 0 && <span>· {t("pulls.comments", { count: pull.comments })}</span>}
                    </span>
                  </PanelDetail>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {refreshedAt !== null && (
        <footer className="px-2.5 pb-1 text-[10px] text-ink-faint">
          {t("pulls.footer", { count: meta?.pulls.length ?? 0 })}
        </footer>
      )}
    </div>
  );
}
