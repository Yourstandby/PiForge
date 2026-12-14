"use client";

import { useCallback, useEffect, useState } from "react";

import { useI18n } from "./I18nProvider";
import { GitHubIcon } from "./GitHubIcon";
import type { GitSyncSnapshot } from "@/lib/git-sync";
import { pullStateColor, type PullRow } from "@/lib/github/pulls";

/**
 * 浮在对话右上角的仓库小窗（t3 那张悬浮卡的位置）。
 *
 * 只读：分支、与上游的差距、相对上游的增删行数，加两个"打开"动作。
 * 提交 / 推送 / 建 PR 没接 —— 那是写操作，要走授权与二次确认，别藏在一张悬浮卡里。
 *
 * 收起状态记在 localStorage：多数时候你想看的是对话，不想被一块卡片长期占着。
 */
const COLLAPSE_KEY = "pi:repo-widget:collapsed";

export function RepoWidget({ cwd, sessionLabel }: { cwd: string | null; sessionLabel?: string | null }) {
  const { t } = useI18n();
  /** 折叠细项：分支 / 更改 / 其他仓库各自独立（t3 那排 ▾）。 */
  const [openBranch, setOpenBranch] = useState(false);
  const [openChanges, setOpenChanges] = useState(false);
  const [openRepos, setOpenRepos] = useState(false);
  const [otherRepos, setOtherRepos] = useState<string[]>([]);
  const [sync, setSync] = useState<GitSyncSnapshot | null>(null);
  /** 快捷推送：展开一个输入框，明确写提交信息才会动。 */
  const [pushOpen, setPushOpen] = useState(false);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  /** 当前分支对应的 PR（t3 卡片上那行 feat(…): 标题 #118 ✓）。 */
  const [branchPr, setBranchPr] = useState<PullRow | null>(null);
  /** PR 查不到时的原因（没 token、限流、网络不通）——不静默，否则用户以为没 PR。 */
  const [prHint, setPrHint] = useState<string | null>(null);
  const [result, setResult] = useState<{ ok: boolean; prUrl?: string; reason?: string } | null>(null);
  const [collapsed, setCollapsed] = useState(() => {
    if (typeof window === "undefined") return true;
    return window.localStorage.getItem(COLLAPSE_KEY) !== "open";
  });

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

  // 「其他仓库」：读侧栏已有的项目列表，排除当前这个。纯展示，不在这里切项目。
  useEffect(() => {
    if (!cwd) return;
    let alive = true;
    fetch("/api/sidebar-projects", { cache: "no-store" })
      .then((response) => response.json())
      .then((data: unknown) => {
        if (!alive) return;
        const bucket = data as { projects?: { path?: string }[]; paths?: string[]; preferences?: { projects?: { path?: string }[] } };
        const paths = [
          ...(bucket.projects ?? []).map((item) => item.path ?? ""),
          ...(bucket.paths ?? []),
          ...(bucket.preferences?.projects ?? []).map((item) => item.path ?? ""),
        ].filter((path) => path.length > 0 && path !== cwd);
        setOtherRepos([...new Set(paths)].slice(0, 6));
      })
      .catch(() => {
        if (alive) setOtherRepos([]);
      });
    return () => {
      alive = false;
    };
  }, [cwd]);

  /**
   * 查 PR 要用**远端分支名**，不是本地分支名：
   * 本地叫 `local/t3-design`、远端叫 `feat/transcript-t3-design` 时，
   * 拿本地名去 head 过滤永远查不到（PR 挂在远端那个名字上）。
   */
  const remoteBranch = sync?.upstream ? sync.upstream.replace(/^[^/]+\//u, "") : sync?.branch;
  useEffect(() => {
    const branch = remoteBranch;
    if (!cwd || !branch || branch === "HEAD") {
      setBranchPr(null);
      return;
    }
    let alive = true;
    fetch(`/api/github/pulls?cwd=${encodeURIComponent(cwd)}&branch=${encodeURIComponent(branch)}`, { cache: "no-store" })
      .then((response) => response.json())
      .then((data: { pulls?: PullRow[]; ok?: boolean; reason?: string }) => {
        if (!alive) return;
        setBranchPr(data.pulls?.[0] ?? null);
        setPrHint(data.ok === false ? (data.reason ?? "PR 查询失败") : null);
      })
      .catch(() => {
        if (!alive) return;
        setBranchPr(null);
        setPrHint("GitHub 请求没通（网络或代理）");
      });
    return () => {
      alive = false;
    };
  }, [cwd, remoteBranch]);

  /**
   * 提交 + 推送（可选建 PR）。写操作，所以：必须手写提交信息、按钮上写清目标分支、
   * 结果原地展示（哪一步成了/败了都摆出来，不吞错）。
   */
  const submitPush = useCallback(
    async (createPullRequest: boolean) => {
      if (!cwd || message.trim().length === 0 || busy) return;
      setBusy(true);
      setResult(null);
      try {
        const response = await fetch("/api/git/commit-push", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ cwd, message, createPullRequest }),
        });
        const body = (await response.json()) as { ok?: boolean; reason?: string; prUrl?: string };
        setResult({ ok: body.ok === true, ...(body.prUrl ? { prUrl: body.prUrl } : {}), ...(body.reason ? { reason: body.reason } : {}) });
        if (body.ok === true) {
          setMessage("");
          setPushOpen(false);
          void load();
        }
      } catch {
        setResult({ ok: false, reason: t("repo.pushFailed") });
      } finally {
        setBusy(false);
      }
    },
    [busy, cwd, load, message, t],
  );

  const toggle = () => {
    setCollapsed((current) => {
      const next = !current;
      window.localStorage.setItem(COLLAPSE_KEY, next ? "closed" : "open");
      return next;
    });
  };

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
          {sessionLabel ?? repoName ?? t("repo.title")}
        </span>
        {/* 文件夹：把右侧面板切到文件视图（不新开窗口，也不假装能打开系统资源管理器）。 */}
        <button
          type="button"
          onClick={() => window.dispatchEvent(new CustomEvent("piforge:panel-tab", { detail: "files" }))}
          aria-label={t("repo.openFiles")}
          title={t("repo.openFiles")}
          className="shrink-0 rounded p-0.5 text-ink-faint transition-colors hover:bg-[#F1F5FD] hover:text-ink"
        >
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M2 12.6V4.4h3.9l1.3 1.6h6.8v6.6Z" />
          </svg>
        </button>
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

      <div className="mb-1 border-t border-[#EDF1F7] pt-1.5">
        <button
          type="button"
          onClick={() => setOpenBranch((value) => !value)}
          aria-expanded={openBranch}
          className="flex w-full items-center gap-1.5 rounded px-1 py-0.5 text-left transition-colors hover:bg-[#F5F9FF]"
        >
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0 text-ink-faint">
            <circle cx="5" cy="11.4" r="1.5" />
            <circle cx="5" cy="4.4" r="1.5" />
            <circle cx="11.4" cy="4.4" r="1.5" />
            <path d="M5 5.9v3.9M11.4 5.9c0 2.2-2.3 2.6-5 2.8" />
          </svg>
          <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-ink">{sync.branch ?? "—"}</span>
          <span className={`shrink-0 text-ink-faint transition-transform ${openBranch ? "rotate-180" : ""}`}>
            <svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M4 6.4 8 10.4l4-4" />
            </svg>
          </span>
        </button>
        {openBranch && (
          <div className="mt-0.5 flex flex-col gap-0.5 pl-5 font-mono text-[10px] text-ink-faint">
            <span className="truncate">upstream · {sync.upstream ?? "—"}</span>
            <span className="tabular-nums">↑{sync.ahead} ↓{sync.behind}</span>
            <span className="truncate">origin · {sync.origin ?? "—"}</span>
          </div>
        )}
      </div>

      <button
        type="button"
        onClick={() => setOpenChanges((value) => !value)}
        aria-expanded={openChanges}
        className="flex w-full items-center gap-1.5 rounded px-1 py-0.5 text-left text-[11.5px] text-ink-muted transition-colors hover:bg-[#F5F9FF] hover:text-ink"
      >
        <span className="shrink-0">{t("repo.changes")}</span>
        <span className="min-w-0 flex-1 truncate text-[10px] text-ink-faint">
          {t("repo.compare")} {sync.compareBase ?? sync.upstream ?? "—"}
        </span>
        <span className="shrink-0 font-mono text-[10.5px] tabular-nums">
          <span className="text-[#3E8A63]">+{sync.insertions.toLocaleString()}</span>{" "}
          <span className="text-[#B0443C]">−{sync.deletions.toLocaleString()}</span>
        </span>
        <span className={`shrink-0 text-ink-faint transition-transform ${openChanges ? "rotate-180" : ""}`}>
          <svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M4 6.4 8 10.4l4-4" />
          </svg>
        </span>
      </button>
      {openChanges && (
        <div className="mb-1 flex flex-col gap-0.5 pl-5 font-mono text-[10px] text-ink-faint">
          <span className="tabular-nums">{t("repo.filesChanged", { count: sync.files })}</span>
          <span className="truncate">base · {sync.compareBase ?? "—"}</span>
        </div>
      )}

      {/* 「添加项目脚本」在 t3 是自定义命令；这里落到已有的终端面板，不假装有脚本管理。 */}
      <button
        type="button"
        onClick={() => window.dispatchEvent(new CustomEvent("piforge:panel-tab", { detail: "terminal" }))}
        className="flex w-full items-center gap-1.5 rounded px-1 py-0.5 text-left text-[11.5px] text-ink-muted transition-colors hover:bg-[#F5F9FF] hover:text-ink"
      >
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M3.4 8h9.2M8 3.4v9.2" />
        </svg>
        {t("repo.addScript")}
      </button>

      {otherRepos.length > 0 && (
        <div className="mb-1">
          <button
            type="button"
            onClick={() => setOpenRepos((value) => !value)}
            aria-expanded={openRepos}
            className="flex w-full items-center gap-1.5 rounded px-1 py-0.5 text-left text-[11.5px] text-ink-muted transition-colors hover:bg-[#F5F9FF] hover:text-ink"
          >
            <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M3.4 8h9.2M8 3.4v9.2" />
            </svg>
            <span className="min-w-0 flex-1 truncate text-left">{t("repo.otherRepos")}</span>
            <span className={`shrink-0 text-ink-faint transition-transform ${openRepos ? "rotate-180" : ""}`}>
              <svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M4 6.4 8 10.4l4-4" />
              </svg>
            </span>
          </button>
          {openRepos && (
            <ul className="mt-0.5 flex flex-col gap-0.5 pl-5 font-mono text-[10px] text-ink-faint">
              {otherRepos.map((path) => (
                <li key={path} className="truncate" title={path}>
                  {path.split(/[\\/]/u).pop() || path}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* 当前分支的 PR：有就一行（标题 + 编号），点开去 GitHub。 */}
      {branchPr && (
        <a
          href={branchPr.url}
          target="_blank"
          rel="noreferrer"
          title={`#${branchPr.number} · ${branchPr.title}`}
          className="mb-1 flex items-start gap-1.5 rounded px-1 py-0.5 text-[11px] text-ink-muted transition-colors hover:bg-[#F5F9FF] hover:text-ink"
        >
          <span className="mt-[5px] shrink-0" style={{ color: pullStateColor(branchPr.state) }}>
            <svg width="8" height="8" viewBox="0 0 8 8" aria-hidden="true">
              <circle cx="4" cy="4" r="3.4" fill="currentColor" />
            </svg>
          </span>
          <span className="min-w-0 flex-1 truncate">{branchPr.title}</span>
          <span className="shrink-0 font-mono text-[10.5px] text-ink-faint">#{branchPr.number}</span>
        </a>
      )}

      {!branchPr && prHint && (
        <p className="mb-1 px-1 text-[10px] text-ink-faint" title={prHint}>
          {t("repo.prUnavailable")}
        </p>
      )}

      {/* 快捷推送：点开才出现表单，避免一直摆着一个"会推代码"的按钮。 */}
      <div className="mt-1 border-t border-[#EDF1F7] pt-1.5">
        {!pushOpen ? (
          <button
            type="button"
            onClick={() => setPushOpen(true)}
            disabled={!cwd}
            className="flex w-full items-center gap-1.5 rounded px-1 py-0.5 text-left text-[11.5px] text-ink-muted transition-colors hover:bg-[#F5F9FF] hover:text-ink disabled:opacity-40"
          >
            <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M8 11.6V3.2M4.8 6.4 8 3.2l3.2 3.2" />
              <path d="M3.2 12.6h9.6" />
            </svg>
            {t("repo.commitPush")}
          </button>
        ) : (
          <div className="flex flex-col gap-1">
            <textarea
              value={message}
              onChange={(event) => setMessage(event.target.value)}
              placeholder={t("repo.messagePlaceholder")}
              rows={2}
              className="w-full resize-none rounded-md border border-[#E7E9EE] px-1.5 py-1 font-mono text-[11px] text-ink outline-none placeholder:text-ink-faint focus:border-accent/50"
            />
            <div className="flex flex-wrap items-center gap-1">
              <button
                type="button"
                disabled={busy || message.trim().length === 0}
                onClick={() => void submitPush(false)}
                className="rounded bg-[#EAF2FE] px-1.5 py-0.5 text-[11px] text-accent-strong transition-colors hover:bg-[#DCE9FD] disabled:opacity-40"
              >
                {busy ? t("repo.pushing") : t("repo.commitAndPush")}
              </button>
              <button
                type="button"
                disabled={busy || message.trim().length === 0}
                onClick={() => void submitPush(true)}
                className="rounded bg-[#EAF7F0] px-1.5 py-0.5 text-[11px] text-[#2F7A55] transition-colors hover:bg-[#DCF0E4] disabled:opacity-40"
              >
                {t("repo.commitPushPr")}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setPushOpen(false);
                  setResult(null);
                }}
                className="rounded px-1.5 py-0.5 text-[11px] text-ink-faint transition-colors hover:text-ink"
              >
                {t("repo.cancel")}
              </button>
            </div>
            <p className="px-0.5 text-[10px] text-ink-faint">{t("repo.pushTarget", { branch: sync.branch ?? "" })}</p>
          </div>
        )}
        {result && (
          <p className={`mt-1 px-0.5 text-[10.5px] ${result.ok ? "text-[#2F7A55]" : "text-[#B0443C]"}`}>
            {result.ok ? t("repo.pushDone") : (result.reason ?? t("repo.pushFailed"))}
            {result.prUrl && (
              <a href={result.prUrl} target="_blank" rel="noreferrer" className="ml-1 underline">
                PR
              </a>
            )}
          </p>
        )}
      </div>

      {sync.origin && (
        <a
          href={sync.origin}
          target="_blank"
          rel="noreferrer"
          className="mt-1.5 flex items-center gap-1.5 rounded px-1 py-0.5 text-[11.5px] text-accent-strong transition-colors hover:bg-[#F1F5FD]"
        >
          <GitHubIcon size={12} />
          {t("pulls.openGithub")}
        </a>
      )}
    </div>
  );
}
