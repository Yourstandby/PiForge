"use client";

import { useEffect, useState } from "react";
import { useI18n } from "../I18nProvider";
import type { SidebarProject } from "./projects";

export type ProjectDeleteMode = "archive" | "purge";

/**
 * 「删除项目…」确认框。
 *
 * 条数从服务端取（`mode: "count"`），不数侧栏里已加载的会话：首页只加载 20 条 +
 * 每项目最新一条，拿客户端那份算数字，用户会以为只删了 3 条，刷新后项目又回来。
 * 默认「移入回收站」（30 天内可恢复），永久删除必须由用户显式改选。
 */
export function DeleteProjectDialog({ project, onCancel, onConfirm }: {
  project: SidebarProject;
  onCancel: () => void;
  onConfirm: (mode: ProjectDeleteMode) => Promise<void>;
}) {
  const { t } = useI18n();
  const [count, setCount] = useState<number | null>(null);
  const [mode, setMode] = useState<ProjectDeleteMode>("archive");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const response = await fetch("/api/sessions/project", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ cwd: project.cwd, mode: "count" }),
        });
        if (!response.ok) throw new Error(String(response.status));
        const data = (await response.json()) as { count?: unknown };
        if (!cancelled) setCount(typeof data.count === "number" ? data.count : 0);
      } catch (cause) {
        if (!cancelled) setError(cause instanceof Error ? cause.message : t("common.failed"));
      }
    })();
    return () => { cancelled = true; };
  }, [project.cwd, t]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) onCancel();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [busy, onCancel]);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await onConfirm(mode);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("common.failed"));
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[1200] flex items-center justify-center bg-black/30 p-4" onMouseDown={(event) => {
      if (event.target === event.currentTarget && !busy) onCancel();
    }}>
      <div role="dialog" aria-modal="true" aria-labelledby="delete-project-title" className="w-[430px] max-w-full rounded-xl bg-white p-4 text-[13px] text-ink shadow-popover">
        <h2 id="delete-project-title" className="text-[14px] font-semibold">
          {t("sidebar.deleteProject.title", { name: project.name || project.cwd })}
        </h2>
        <p className="mt-2 break-all text-[11px] text-ink-faint">{project.cwd}</p>
        <p className="mt-3 text-ink-soft">
          {count === null ? t("sidebar.deleteProject.counting")
            : count === 0 ? t("sidebar.deleteProject.empty")
              : t("sidebar.deleteProject.body", { count: String(count) })}
        </p>

        <div className="mt-3 flex flex-col gap-2">
          <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-black/[0.06] p-2 hover:bg-gray-50">
            <input type="radio" name="delete-project-mode" className="mt-0.5" checked={mode === "archive"} disabled={busy}
              onChange={() => setMode("archive")} />
            <span>
              <span className="block">{t("sidebar.deleteProject.archive")}</span>
              <span className="block text-[11px] text-ink-faint">{t("sidebar.deleteProject.archiveHint")}</span>
            </span>
          </label>
          <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-black/[0.06] p-2 hover:bg-gray-50">
            <input type="radio" name="delete-project-mode" className="mt-0.5" checked={mode === "purge"} disabled={busy}
              onChange={() => setMode("purge")} />
            <span>
              <span className="block text-[#c2554e]">{t("sidebar.deleteProject.purge")}</span>
              <span className="block text-[11px] text-ink-faint">{t("sidebar.deleteProject.purgeHint")}</span>
            </span>
          </label>
        </div>

        {error && <p role="status" className="mt-2 text-[11px] text-[#c2554e]">{error}</p>}

        <div className="mt-4 flex justify-end gap-2">
          <button type="button" className="rounded-lg bg-gray-100 px-3 py-1.5 text-ink-soft hover:bg-gray-200 disabled:opacity-50" disabled={busy} onClick={onCancel}>
            {t("common.cancel")}
          </button>
          <button
            type="button"
            className="rounded-lg bg-[#c2554e] px-3 py-1.5 text-white hover:bg-[#a8453f] disabled:opacity-50"
            disabled={busy || count === null}
            onClick={() => void submit()}
          >
            {busy ? t("sidebar.deleteProject.working") : count === 0 ? t("sidebar.deleteProject.removeOnly") : t("common.delete")}
          </button>
        </div>
      </div>
    </div>
  );
}
