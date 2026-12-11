"use client";

import { useRef, useState } from "react";
import { PanelLeftClose, Plus } from "lucide-react";
import { NewProjectModal } from "./NewProjectModal";
import { SidebarIcon } from "./SidebarIcon";
import { ProjectSortMenu } from "./ProjectSortMenu";
import type { ProjectSortMode } from "./projects";
import { useI18n } from "../I18nProvider";

interface SidebarHeaderProps {
  selectedCwd: string | null;
  onNewSession: (cwd: string) => void;
  onAddProject: (cwd: string) => void;
  /** Shift+点击「+」：在独立窗口里打开项目（Electron 多窗口）。 */
  onOpenProjectWindow?: () => void;
  loadSessions: () => Promise<void>;
  sessionRefreshDone: boolean;
  searchQuery: string;
  onSearchQueryChange: (query: string) => void;
  sortMode: ProjectSortMode;
  onSortModeChange: (mode: ProjectSortMode, animate: boolean) => void;
  onCollapse?: () => void;
}

export function SidebarHeader({ selectedCwd, onNewSession, onAddProject, onOpenProjectWindow, loadSessions, sessionRefreshDone, searchQuery, onSearchQueryChange, sortMode, onSortModeChange, onCollapse }: SidebarHeaderProps) {
  const { t } = useI18n();
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);

  return (
    <header className="sidebar-header">
      <div className="sidebar-title-row">
        <div className="flex min-w-0 flex-1">
          <button
            className="sidebar-new-session-button"
            onClick={() => selectedCwd && onNewSession(selectedCwd)}
            disabled={!selectedCwd}
            title={selectedCwd ? t("sidebar.newSessionIn", { path: selectedCwd }) : t("sidebar.selectProjectFirst")}
          >
            <SidebarIcon name="plus" size={14} />
            {t("sidebar.newSession")}
          </button>
        </div>
        <button
          type="button"
          onClick={onCollapse}
          aria-label={t("sidebar.collapse")}
          title={t("sidebar.collapseHint")}
          className="sidebar-heading-action"
        >
          <PanelLeftClose size={15} strokeWidth={1.75} aria-hidden="true" />
        </button>
      </div>
      <div className="sidebar-search">
        <SidebarIcon name="search" size={14} />
        <input ref={searchRef} type="search" value={searchQuery} onChange={(event) => onSearchQueryChange(event.target.value)} onKeyDown={(event) => {
          if (event.key === "Escape" && searchQuery) {
            event.stopPropagation();
            onSearchQueryChange("");
          }
        }} placeholder={t("sidebar.searchPlaceholder")} aria-label={t("sidebar.searchPlaceholder")} />
        {searchQuery && <button className="sidebar-icon-button" aria-label={t("sidebar.clearSearch")} onClick={() => { onSearchQueryChange(""); searchRef.current?.focus(); }}><SidebarIcon name="close" size={12} /></button>}
      </div>
      {/* 「项目」标题行：左边标题，右边常显的工具按钮（+ 永远可见，不受 hover 影响） */}
      {/* 标题行只留两个常显控件（排序 + 新建项目）：刷新是低频动作，hover 才出现。
         「新建项目」去掉文字，名字进 title —— 标题行不是按钮条。 */}
      <div className="sidebar-section-heading">
        <span>{t("sidebar.projects")}</span>
        <div className="flex items-center gap-1">
          <ProjectSortMenu value={sortMode} onChange={onSortModeChange} />
          <button
            type="button"
            onClick={() => void loadSessions()}
            title={t("sidebar.refreshSessions")}
            aria-label={t("sidebar.refreshSessions")}
            className="sidebar-heading-action sidebar-heading-action--quiet"
          >
            <SidebarIcon name={sessionRefreshDone ? "check" : "refresh"} size={13} />
          </button>
          <button
            type="button"
            onClick={(event) => {
              if (event.shiftKey && onOpenProjectWindow) {
                onOpenProjectWindow();
                return;
              }
              setNewProjectOpen(true);
            }}
            title={onOpenProjectWindow ? `${t("sidebar.addProject")}（Shift+点击：在新窗口打开）` : t("sidebar.addProject")}
            aria-label={t("sidebar.addProject")}
            aria-haspopup="dialog"
            className="sidebar-heading-action z-50"
          >
            <Plus size={13} strokeWidth={2} aria-hidden="true" />
          </button>
        </div>
      </div>
      <NewProjectModal
        open={newProjectOpen}
        onClose={() => setNewProjectOpen(false)}
        onAddProject={onAddProject}
      />
    </header>
  );
}
