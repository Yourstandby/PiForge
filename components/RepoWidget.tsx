"use client";

import { useCallback, useEffect, useState } from "react";

import { GitHubIcon } from "./GitHubIcon";
import { useI18n } from "./I18nProvider";
import { Panel, PanelDetail, PanelHeader, PanelRow } from "./Panel";
import { getElectronApi } from "@/lib/electron-api";
import { readCachedGitSync, writeCachedGitSync } from "@/lib/repo-sync-cache";
import type { GitSyncSnapshot } from "@/lib/git-sync";
import { projectNameFromCwd } from "@/lib/project-name";
import { pullStateColor, type PullRow } from "@/lib/github/pulls";

/**
 * 浮在对话右上角的仓库小窗（t3 那张卡的位置）。
 *
 * 全部用 Panel / PanelRow 拼：度量写在那两个组件里，这里只决定"放哪几行"。
 * 分支那行点开是**弹层**（t3 同款），不是就地长出一行小字 —— 就地展开会把卡片撑高、
 * 还会把下面的行推走，是"看起来不精致"的主要来源。
 *
 * 只读 + 一个明确的写动作（提交/推送/建 PR）。收起状态记 localStorage。
 */
const COLLAPSE_KEY = "pi:repo-widget:collapsed";

/** 卡片行的可拖动顺序（localStorage 持久化）：未知 id 丢弃，缺的补到末尾。 */
type RowId =
  | "branch"
  | "editor"
  | "pr"
  | "push"
  | "changes"
  | "script"
  | "skills"
  | "mcp"
  | "extensions"
  | "repos"
  | "github";
const DEFAULT_ROW_ORDER: RowId[] = [
  "branch",
  "editor",
  "pr",
  "push",
  "changes",
  "script",
  "skills",
  "mcp",
  "extensions",
  "repos",
  "github",
];
const ROW_ORDER_KEY = "pi:repo-widget:row-order";

function readRowOrder(): RowId[] {
  try {
    const raw: unknown = JSON.parse(window.localStorage.getItem(ROW_ORDER_KEY) ?? "null");
    if (Array.isArray(raw)) {
      /* 旧版把能力三行合成一个 "caps"：拆成三块，别让用户的旧顺序白存。 */
      const flat = raw.flatMap((id) => (id === "caps" ? ["skills", "mcp", "extensions"] : [id]));
      const kept = [...new Set(flat.filter((id): id is RowId => DEFAULT_ROW_ORDER.includes(id as RowId)))];
      return [...kept, ...DEFAULT_ROW_ORDER.filter((id) => !kept.includes(id))];
    }
  } catch {
    /* 坏值就当没存过 */
  }
  return DEFAULT_ROW_ORDER;
}

/** 能力计数 / 其他仓库 / 本机编辑器按 cwd 缓存：再次打开卡片时同步出值，不等网络。 */
type Aux = {
  counts: { skills: number; mcp: number; plugins: number } | null;
  otherRepos: string[];
  editors: Array<{ id: string; label: string; command: string }>;
};
const auxKey = (cwd: string) => `pi:repo-widget:aux:${cwd}`;
const EMPTY_AUX: Aux = { counts: null, otherRepos: [], editors: [] };
function readAux(cwd: string | null): Aux {
  if (!cwd || typeof window === "undefined") return EMPTY_AUX;
  try {
    const raw = JSON.parse(window.localStorage.getItem(auxKey(cwd)) ?? "null") as Partial<Aux> | null;
    if (!raw) return EMPTY_AUX;
    return { counts: raw.counts ?? null, otherRepos: raw.otherRepos ?? [], editors: raw.editors ?? [] };
  } catch {
    return EMPTY_AUX;
  }
}

const Chevron = ({ open }: { open: boolean }) => (
  <svg
    width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor"
    strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"
    className={`transition-transform ${open ? "rotate-180" : ""}`}
  >
    <path d="M4 6.4 8 10.4l4-4" />
  </svg>
);

const BranchGlyph = () => (
  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <circle cx="5" cy="11.4" r="1.5" />
    <circle cx="5" cy="4.4" r="1.5" />
    <circle cx="11.4" cy="4.4" r="1.5" />
    <path d="M5 5.9v3.9M11.4 5.9c0 2.2-2.3 2.6-5 2.8" />
  </svg>
);

const PushGlyph = () => (
  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M8 11.6V3.2M4.8 6.4 8 3.2l3.2 3.2" />
    <path d="M3.2 12.6h9.6" />
  </svg>
);

const PlusGlyph = () => (
  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true">
    <path d="M3.4 8h9.2M8 3.4v9.2" />
  </svg>
);

const FolderGlyph = () => (
  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M2 12.6V4.4h3.9l1.3 1.6h6.8v6.6Z" />
  </svg>
);

const ChangesGlyph = () => (
  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M3.2 4.4h9.6M3.2 8h6.4M3.2 11.6h9.6" />
  </svg>
);

const SkillGlyph = () => (
  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M8 2.6 9.4 6.6 13.4 8 9.4 9.4 8 13.4 6.6 9.4 2.6 8 6.6 6.6z" />
  </svg>
);

const ServerGlyph = () => (
  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="2.4" y="3" width="11.2" height="4.2" rx="1.2" />
    <rect x="2.4" y="8.8" width="11.2" height="4.2" rx="1.2" />
    <path d="M4.9 5.1h.01M4.9 10.9h.01" />
  </svg>
);

const PluginGlyph = () => (
  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M3 6.6h1.8V4.8a1.3 1.3 0 0 1 2.6 0v1.8H13v6H3z" />
  </svg>
);

export function RepoWidget({ cwd, sessionId }: { cwd: string | null; sessionId?: string | null }) {
  const { t } = useI18n();
  // 首屏先用上次缓存的快照（分支名立即上屏），随后 /api/git/sync 后台刷新。
  const [sync, setSync] = useState<GitSyncSnapshot | null>(() => readCachedGitSync<GitSyncSnapshot>(cwd));
  const [counts, setCounts] = useState<{ skills: number; mcp: number; plugins: number } | null>(() => readAux(cwd).counts);
  const [loadedSkills, setLoadedSkills] = useState<number | null>(null);
  const [branchPr, setBranchPr] = useState<PullRow | null>(null);
  const [prHint, setPrHint] = useState<string | null>(null);
  const [otherRepos, setOtherRepos] = useState<string[]>(() => readAux(cwd).otherRepos);
  const [openBranch, setOpenBranch] = useState(false);
  const [openChanges, setOpenChanges] = useState(false);
  const [openRepos, setOpenRepos] = useState(false);
  const [pushOpen, setPushOpen] = useState(false);
  /** 本机装了的外部编辑器；空数组 = 不渲染这一行（浏览器 dev / 没装 VS Code）。 */
  const [editors, setEditors] = useState<Array<{ id: string; label: string; command: string }>>(() => readAux(cwd).editors);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; prUrl?: string; reason?: string } | null>(null);
  const [collapsed, setCollapsed] = useState(() => {
    if (typeof window === "undefined") return true;
    return window.localStorage.getItem(COLLAPSE_KEY) !== "open";
  });

  useEffect(() => {
    let alive = true;
    const pending = getElectronApi()?.detectEditors?.();
    if (!pending) return;
    void pending
      .then((list) => {
        if (alive && Array.isArray(list)) setEditors(list);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  const load = useCallback(async () => {
    if (!cwd) return;
    try {
      const response = await fetch(`/api/git/sync?cwd=${encodeURIComponent(cwd)}`, { cache: "no-store" });
      const snapshot = (await response.json()) as GitSyncSnapshot;
      writeCachedGitSync(cwd, snapshot);
      setSync(snapshot);
    } catch {
      setSync(null);
    }
  }, [cwd]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!cwd) return;
    let alive = true;
    fetch("/api/sidebar-projects", { cache: "no-store" })
      .then((response) => response.json())
      .then((data: unknown) => {
        if (!alive) return;
        const bucket = data as {
          projects?: { path?: string }[];
          paths?: string[];
          preferences?: { projects?: { path?: string }[] };
        };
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

  /** 查 PR 用远端分支名：本地 local/x、远端 feat/y 时，只有后者能查到。 */
  const remoteBranch = sync?.upstream ? sync.upstream.replace(/^[^/]+\//u, "") : sync?.branch;
  useEffect(() => {
    if (!cwd || !remoteBranch || remoteBranch === "HEAD") {
      setBranchPr(null);
      return;
    }
    let alive = true;
    fetch(`/api/github/pulls?cwd=${encodeURIComponent(cwd)}&branch=${encodeURIComponent(remoteBranch)}`, { cache: "no-store" })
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

  /** 打开并切到某个面板：走 Workbench 的 piforge:panel-open（它会先把右侧面板展开）。 */
  const openPanel = (tab: string) => window.dispatchEvent(new CustomEvent("piforge:panel-open", { detail: tab }));
  const openSettings = (tab: "skills" | "mcp" | "extensions") =>
    window.dispatchEvent(new CustomEvent("piforge:open-settings", { detail: { tab } }));

  const [rowOrder, setRowOrder] = useState<RowId[]>(DEFAULT_ROW_ORDER);
  const [draggingRow, setDraggingRow] = useState<RowId | null>(null);

  useEffect(() => setRowOrder(readRowOrder()), []);

  /**
   * 行拖拽：整块 draggable，拖过别行就换位（实时），松手写回 localStorage。
   * 行里的按钮是整体拖拽中的子元素，正常的点击不受影响（没拖动就是 click）。
   */
  /**
   * 拖拽拆成两半：把手（draggable）负责起拖，整块只接 dragover 换位。
   * 不能把整块设成 draggable —— 行里是 <button>，Chrome 从按钮上按下不会启动祖先的拖拽，
   * 那样整行拖不动（实测就是这样）。
   */
  const rowDragHandle = (id: RowId) => ({
    draggable: true,
    onDragStart: () => setDraggingRow(id),
    onDragEnd: () => {
      setDraggingRow(null);
      setRowOrder((current) => {
        window.localStorage.setItem(ROW_ORDER_KEY, JSON.stringify(current));
        return current;
      });
    },
  });

  const rowDrop = (id: RowId) => ({
    style: { order: Math.max(0, rowOrder.indexOf(id)), opacity: draggingRow === id ? 0.4 : undefined },
    onDragOver: (event: { preventDefault(): void }) => {
      if (!draggingRow || draggingRow === id) return;
      event.preventDefault();
      setRowOrder((current) => {
        const from = current.indexOf(draggingRow);
        const to = current.indexOf(id);
        if (from < 0 || to < 0 || from === to) return current;
        const next = [...current];
        next.splice(to, 0, next.splice(from, 1)[0]!);
        return next;
      });
    },
  });

  /* 本会话加载了几个技能：拿来和总数一起显示成 1/36。 */
  useEffect(() => {
    if (!sessionId) return;
    const controller = new AbortController();
    fetch(`/api/sessions/${sessionId}/skills`, { signal: controller.signal })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { loaded?: unknown[] } | null) =>
        setLoadedSkills(Array.isArray(data?.loaded) ? data.loaded.length : null),
      )
      .catch(() => setLoadedSkills(null));
    return () => controller.abort();
  }, [sessionId]);

  /* 能力计数：只读两个接口，失败就当没有 —— 卡片不该因为数不出来而报错。 */
  useEffect(() => {
    if (!cwd) return;
    const controller = new AbortController();
    const get = (url: string) =>
      fetch(url, { signal: controller.signal })
        .then((res) => (res.ok ? res.json() : null))
        .catch(() => null) as Promise<{ skills?: unknown[]; extensions?: unknown[]; servers?: unknown[] } | null>;
    void Promise.all([get(`/api/extensions?cwd=${encodeURIComponent(cwd)}`), get(`/api/mcp?cwd=${encodeURIComponent(cwd)}`)]).then(
      ([extensions, mcp]) => {
        setCounts({
          skills: extensions?.skills?.length ?? 0,
          plugins: extensions?.extensions?.length ?? 0,
          mcp: mcp?.servers?.length ?? 0,
        });
      },
    );
    return () => controller.abort();
  }, [cwd]);

  useEffect(() => {
    if (!cwd || typeof window === "undefined") return;
    try {
      window.localStorage.setItem(auxKey(cwd), JSON.stringify({ counts, otherRepos, editors }));
    } catch {
      /* 写不进去就算了 */
    }
  }, [cwd, counts, otherRepos, editors]);

  const repoName = sync?.origin?.replace(/^https:\/\/github\.com\//u, "") ?? null;

  // 收起态不等 /api/git/sync：没有缓存时也先出胶囊（分支显示 —），数据回来再替换。
  if (collapsed) {
    return (
      <button
        type="button"
        onClick={toggle}
        title={repoName ?? t("repo.title")}
        className="absolute right-3 top-3 z-30 flex h-7 items-center gap-1.5 rounded-full border border-[#D8DEE8] bg-[linear-gradient(120deg,#EEF2F7_0%,#E3F1EE_45%,#E9E4F7_100%)] px-2.5 text-[11px] text-[#3D444D] shadow-[0_1px_2px_rgba(16,24,40,0.06)] hover:bg-[linear-gradient(120deg,#E4EBF5_0%,#D6EBE6_45%,#DED6F3_100%)]"
      >
        <span className="text-[#6E7781]">
          <BranchGlyph />
        </span>
        <span className="max-w-[8rem] truncate font-mono">{sync?.branch ?? "—"}</span>
      </button>
    );
  }

  if (!sync || (!sync.branch && !sync.origin)) return null;

  return (
    <Panel className="absolute right-3 top-3 z-30 flex w-[16.5rem] flex-col">
      <PanelHeader
        trailing={
          <>
            <button
              type="button"
              onClick={() => openPanel("files")}
              aria-label={t("repo.openFiles")}
              title={t("repo.openFiles")}
              className="flex size-6 items-center justify-center rounded-md text-[#6E7781] transition-colors hover:bg-[#F5F7FA] hover:text-[#1F2328]"
            >
              <FolderGlyph />
            </button>
            <button
              type="button"
              onClick={toggle}
              aria-label={t("repo.collapse")}
              title={t("repo.collapse")}
              className="flex size-6 items-center justify-center rounded-md text-[#6E7781] transition-colors hover:bg-[#F5F7FA] hover:text-[#1F2328]"
            >
              <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true">
                <path d="M4 8h8" />
              </svg>
            </button>
          </>
        }
      >
        <span title={cwd ?? repoName ?? ""}>{projectNameFromCwd(cwd) ?? repoName ?? t("repo.title")}</span>
      </PanelHeader>

      {/* 分支：点开是弹层（t3 同款），卡片高度不变。 */}
      <div className="relative repo-row" {...rowDrop("branch")}>
        <span className="repo-handle" {...rowDragHandle("branch")} title="拖动排序">⋮</span>
        <PanelRow
          icon={<BranchGlyph />}
          onClick={() => setOpenBranch((value) => !value)}
          trailing={
            <span className="flex items-center gap-1.5 font-mono tabular-nums">
              {(sync.ahead > 0 || sync.behind > 0) && (
                <span>
                  ↑{sync.ahead} ↓{sync.behind}
                </span>
              )}
              <Chevron open={openBranch} />
            </span>
          }
        >
          <span className="font-mono text-[11px] text-[#1F2328]">{sync.branch ?? "—"}</span>
        </PanelRow>
        {openBranch && (
          <div className="absolute left-2 right-2 top-full z-40 mt-1 rounded-lg border border-[#E7E9EE] bg-white p-1.5 shadow-[0_8px_24px_rgba(16,24,40,0.12)]">
            <p className="px-1 pb-1 text-[10px] uppercase tracking-[0.08em] text-[#6E7781]">{t("repo.upstreamTitle")}</p>
            <PanelDetail>
              <span className="truncate font-mono">{sync.upstream ?? "—"}</span>
              <span className="truncate font-mono">{sync.origin ?? "—"}</span>
              <span className="tabular-nums">
                ↑{sync.ahead} ↓{sync.behind}
              </span>
            </PanelDetail>
          </div>
        )}
      </div>

      {editors.length > 0 && (
        <div {...rowDrop("editor")} className="repo-row">
          <span className="repo-handle" {...rowDragHandle("editor")} title="拖动排序">⋮</span>
          <PanelRow
            icon={
              <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">
                <path
                  d="M10.4 1.6 4.2 7.2 1.7 5.3.8 5.8v4.4l.9.5 2.5-1.9 6.2 5.6 3.8-1.9V3.5zM10.4 4.8v6.4L6.6 8z"
                  fill="currentColor"
                />
              </svg>
            }
            onClick={() => {
              if (!cwd) return;
              // 失败（权限 / 编辑器刚被卸）静默：探测通过才渲染这一行，剩下的概率不值得弹窗。
              void getElectronApi()?.openInEditor?.(editors[0]!.id, cwd)?.catch?.(() => {});
            }}
          >
            {editors[0]!.id === "vscode"
              ? t("repo.openInVscode")
              : `${t("repo.openInEditor")} ${editors[0]!.label}`}
          </PanelRow>
        </div>
      )}

      {branchPr && (
        <button
          type="button"
          {...rowDrop("pr")}
          onClick={() => {
            window.dispatchEvent(
              new CustomEvent("piforge:browser-navigate", { detail: { url: branchPr.url } }),
            );
            window.dispatchEvent(new CustomEvent("piforge:panel-open", { detail: "browser" }));
          }}
          title={`#${branchPr.number} · ${branchPr.title}`}
          className="repo-row flex h-7 w-full cursor-pointer items-center gap-2 rounded-md border-none bg-transparent px-2 text-left text-[12px] text-[#3D444D] transition-colors hover:bg-[#F5F7FA]"
        >
          <span className="repo-handle" {...rowDragHandle("pr")} title="拖动排序">⋮</span>
          <span className="flex w-4 shrink-0 items-center justify-center" style={{ color: pullStateColor(branchPr.state) }}>
            <svg width="8" height="8" viewBox="0 0 8 8" aria-hidden="true">
              <circle cx="4" cy="4" r="3.4" fill="currentColor" />
            </svg>
          </span>
          <span className="min-w-0 flex-1 truncate">{branchPr.title}</span>
          <span className="shrink-0 font-mono text-[11px] text-[#6E7781]">#{branchPr.number}</span>
        </button>
      )}
      {!branchPr && prHint && (
        <p {...rowDrop("pr")} className="repo-row flex items-center gap-2 px-2 pb-1 text-[10px] text-[#6E7781]" title={prHint}>
          <span className="repo-handle" {...rowDragHandle("pr")} title="拖动排序">⋮</span>
          <span className="min-w-0 flex-1 truncate">{prHint}</span>
        </p>
      )}

      <div {...rowDrop("push")} className="repo-row">
        <span className="repo-handle" {...rowDragHandle("push")} title="拖动排序">⋮</span>
      <PanelRow
        icon={<PushGlyph />}
        onClick={() => setPushOpen((value) => !value)}
        trailing={<Chevron open={pushOpen} />}
      >
        {t("repo.commitPush")}
      </PanelRow>

      {pushOpen && (
        <div className="flex flex-col gap-1 px-2 pb-1.5 pt-0.5">
          <textarea
            value={message}
            onChange={(event) => setMessage(event.target.value)}
            placeholder={t("repo.messagePlaceholder")}
            rows={2}
            className="w-full resize-none rounded-md border border-[#E7E9EE] px-1.5 py-1 font-mono text-[11px] text-[#1F2328] outline-none placeholder:text-[#9AA4B2] focus:border-[#1A85D4]/50"
          />
          <div className="flex flex-wrap items-center gap-1">
            <button
              type="button"
              disabled={busy || message.trim().length === 0}
              onClick={() => void submitPush(false)}
              className="rounded-md bg-[#EEF3FB] px-1.5 py-1 text-[11px] text-[#1A5FB4] transition-colors hover:bg-[#E3ECF9] disabled:opacity-40"
            >
              {busy ? t("repo.pushing") : t("repo.commitAndPush")}
            </button>
            <button
              type="button"
              disabled={busy || message.trim().length === 0}
              onClick={() => void submitPush(true)}
              className="rounded-md bg-[#EAF7F0] px-1.5 py-1 text-[11px] text-[#2F7A55] transition-colors hover:bg-[#DCF0E4] disabled:opacity-40"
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
              className="rounded-md px-1.5 py-1 text-[11px] text-[#6E7781] transition-colors hover:text-[#1F2328]"
            >
              {t("repo.cancel")}
            </button>
          </div>
          <p className="text-[10px] text-[#6E7781]">{t("repo.pushTarget", { branch: sync.branch ?? "" })}</p>
          {result && (
            <p className={`text-[10px] ${result.ok ? "text-[#2F7A55]" : "text-[#B0443C]"}`}>
              {result.ok ? t("repo.pushDone") : (result.reason ?? t("repo.pushFailed"))}
              {result.prUrl && (
                <a href={result.prUrl} target="_blank" rel="noreferrer" className="ml-1 underline">
                  PR
                </a>
              )}
            </p>
          )}
        </div>
      )}
      </div>

      <div className="relative repo-row" {...rowDrop("changes")}>
        <span className="repo-handle" {...rowDragHandle("changes")} title="拖动排序">⋮</span>
      <PanelRow
        icon={<ChangesGlyph />}
        onClick={() => setOpenChanges((value) => !value)}
        trailing={
          <span className="flex items-center gap-1.5 font-mono text-[11px] tabular-nums">
            <span className="text-[#3E8A63]">+{sync.insertions.toLocaleString()}</span>
            <span className="text-[#B0443C]">−{sync.deletions.toLocaleString()}</span>
            <Chevron open={openChanges} />
          </span>
        }
      >
        <span className="flex min-w-0 items-center gap-1">
          <span className="shrink-0">{t("repo.changes")}</span>
          <span className="min-w-0 truncate text-[10px] text-[#6E7781]">
            {t("repo.compare")} {sync.compareBase ?? sync.upstream ?? "—"}
          </span>
        </span>
      </PanelRow>
      {openChanges && (
        <div className="absolute left-2 right-2 top-full z-40 mt-1 rounded-lg border border-[#E7E9EE] bg-white p-1.5 shadow-[0_8px_24px_rgba(16,24,40,0.12)]">
          <p className="px-1 pb-1 text-[10px] uppercase tracking-[0.08em] text-[#6E7781]">
            {t("repo.compare")} {sync.compareBase ?? sync.upstream ?? "—"}
          </p>
          <div className="flex flex-col">
            {([
              ["repo.groupCode", sync.groups.code],
              ["repo.groupTest", sync.groups.test],
              ["repo.groupGenerated", sync.groups.generated],
              ["repo.groupTotal", sync.groups.total],
            ] as const).map(([labelKey, group], index) => (
              <div
                key={labelKey}
                className={`flex items-center gap-2 px-1 py-0.5 text-[11px] ${
                  index === 3 ? "mt-0.5 border-t border-[#E7E9EE] pt-1 font-medium" : ""
                }`}
              >
                <span className="min-w-0 flex-1 truncate text-[#3D444D]">{t(labelKey)}</span>
                <span className="shrink-0 font-mono tabular-nums">
                  <span className="text-[#3E8A63]">+{group.insertions.toLocaleString()}</span>{" "}
                  <span className="text-[#B0443C]">−{group.deletions.toLocaleString()}</span>
                </span>
              </div>
            ))}
          </div>
          {/* 两个口径必须分开写：上面是"相对基线（含已提交）"，这里是"还没提交"。
              合成一个数字会和 Git 面板的"0 个改动"打架。 */}
          <p className="px-1 pt-1 text-[10px] text-[#6E7781]">
            {t("repo.filesChanged", { count: sync.files })} · {t("repo.uncommitted", { count: sync.uncommittedFiles })}
          </p>
          {/* 跳到 Git 面板看这些文件与差异：这段是"去哪儿看"的入口，不是"在这里全摊开"。 */}
          <button
            type="button"
            onClick={() => openPanel("git")}
            className="mt-1 flex w-full items-center gap-1.5 rounded-md px-1 py-1 text-left text-[11px] text-[#1A5FB4] transition-colors hover:bg-[#F5F7FA]"
          >
            <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M6.2 3.4h6.4v6.4" />
              <path d="M12.6 3.4 4.2 11.8" />
              <path d="M3.6 7.4v5h5" />
            </svg>
            {t("repo.openDiff")}
          </button>
        </div>
      )}
      </div>

      <div {...rowDrop("script")} className="repo-row">
        <span className="repo-handle" {...rowDragHandle("script")} title="拖动排序">⋮</span>
        <PanelRow icon={<PlusGlyph />} onClick={() => openPanel("terminal")}>
          {t("repo.addScript")}
        </PanelRow>
      </div>

      {/* 能力清单：这里只报数 + 跳转，增删改留在设置页（那边有确认与校验）。 */}
      {counts && (
        <>
          <div {...rowDrop("skills")} className="repo-row">
            <span className="repo-handle" {...rowDragHandle("skills")} title="拖动排序">⋮</span>
            <PanelRow
              icon={<SkillGlyph />}
              onClick={() => openSettings("skills")}
              trailing={loadedSkills ? `${loadedSkills}/${counts.skills}` : counts.skills}
              title={loadedSkills ? `本会话已加载 ${loadedSkills} 个，共 ${counts.skills} 个` : undefined}
            >
              {t("repo.skills")}
            </PanelRow>
          </div>
          <div {...rowDrop("mcp")} className="repo-row">
            <span className="repo-handle" {...rowDragHandle("mcp")} title="拖动排序">⋮</span>
            <PanelRow icon={<ServerGlyph />} onClick={() => openSettings("mcp")} trailing={counts.mcp}>
              {t("repo.mcp")}
            </PanelRow>
          </div>
          <div {...rowDrop("extensions")} className="repo-row">
            <span className="repo-handle" {...rowDragHandle("extensions")} title="拖动排序">⋮</span>
            <PanelRow icon={<PluginGlyph />} onClick={() => openSettings("extensions")} trailing={counts.plugins}>
              {t("extension.extensions")}
            </PanelRow>
          </div>
        </>
      )}

      {otherRepos.length > 0 && (
        <div {...rowDrop("repos")} className="repo-row flex flex-col">
          <span className="repo-handle" {...rowDragHandle("repos")} title="拖动排序">⋮</span>
          <PanelRow icon={<PlusGlyph />} onClick={() => setOpenRepos((value) => !value)} trailing={<Chevron open={openRepos} />}>
            {t("repo.otherRepos")}
          </PanelRow>
          {openRepos && (
            <PanelDetail>
              {otherRepos.map((path) => (
                <span key={path} className="truncate font-mono" title={path}>
                  {path.split(/[\\/]/u).pop() || path}
                </span>
              ))}
            </PanelDetail>
          )}
        </div>
      )}

      {sync.origin && (
        <button
          type="button"
          {...rowDrop("github")}
          onClick={() => {
            // 在内置浏览器的右栏打开，不把用户甩到系统浏览器。
            window.dispatchEvent(
              new CustomEvent("piforge:browser-navigate", { detail: { url: sync.origin } }),
            );
            window.dispatchEvent(new CustomEvent("piforge:panel-open", { detail: "browser" }));
          }}
          className="repo-row flex h-7 w-full cursor-pointer items-center gap-2 rounded-md border-none bg-transparent px-2 text-left text-[12px] text-[#1A5FB4] transition-colors hover:bg-[#F5F7FA]"
        >
          <span className="repo-handle" {...rowDragHandle("github")} title="拖动排序">⋮</span>
          <span className="flex w-4 shrink-0 items-center justify-center">
            <GitHubIcon size={12} />
          </span>
          <span className="min-w-0 flex-1 truncate">{t("pulls.openGithub")}</span>
        </button>
      )}
    </Panel>
  );
}
