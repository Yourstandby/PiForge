"use client";

import { useEffect, useState, useCallback, useRef, useMemo, type ReactNode } from "react";
import type { SessionInfo } from "@/lib/types";
import { SidebarHeader } from "./session-sidebar/SidebarHeader";
import { SessionTreeItem } from "./session-sidebar/SessionTree";
import { ProjectGroup } from "./session-sidebar/ProjectGroup";
import { SidebarIcon } from "./session-sidebar/SidebarIcon";
import { addProjectPathToPreferences, applyProjectSettings, groupProjects, partitionProjects, projectExpanded, projectKey, projectName, projectRootOf, recentProjectKeys, searchProjects, sortProjects, type SidebarProject } from "./session-sidebar/projects";
import { formatDateBucketLabel, groupSessionNodesByDate, type SessionDateGroup } from "./session-sidebar/date-groups";
import { dateGroupContainsSession, dateGroupOpen, dateGroupOpenByDefault, dateGroupStateKey } from "./session-sidebar/session-preview";
import { SortableProjects } from "./session-sidebar/SortableProjects";
import { useSidebarPreferences } from "./session-sidebar/useSidebarPreferences";
import { useI18n } from "./I18nProvider";
import { fetchSessionPage, invalidateSessions, SESSION_PAGE_SIZE, SESSION_PAGE_STEP } from "@/lib/sessions-cache";
import { mergeSessionList } from "./session-sidebar/session-merge";
import { rememberSessionTitles } from "@/lib/session-titles";
import { ErrorNotice } from "./ErrorNotice";
import { SidebarErrorBoundary } from "./session-sidebar/SidebarErrorBoundary";
import { ContentMatches } from "./session-sidebar/ContentMatches";
import { DeleteProjectDialog, type ProjectDeleteMode } from "./session-sidebar/DeleteProjectDialog";

/** 空分组的稳定引用：少一个每帧新建的数组，ProjectGroup 的 memo 才不被打破。 */
const EMPTY_DATE_GROUPS: SessionDateGroup[] = [];

interface Props {
  selectedSessionId: string | null;
  onSelectSession: (session: SessionInfo, isRestore?: boolean) => void;
  onNewSession?: (sessionId: string, cwd: string) => void;
  initialSessionId?: string | null;
  onInitialRestoreDone?: () => void;
  refreshKey?: number;
  /** 已在标签页打开的会话 id（左栏据此标出"哪些是打开的"）。 */
  openSessionIds?: ReadonlySet<string>;
  onSessionDeleted?: (sessionId: string) => void;
  onBranchSession?: (session: SessionInfo) => void;
  onCloneSession?: (session: SessionInfo) => void;
  onExportSession?: (session: SessionInfo) => void;
  selectedCwd?: string | null;
  onCwdChange?: (cwd: string | null) => void;
  onOpenFile?: (filePath: string, fileName: string) => void;
  explorerRefreshKey?: number;
  onAtMention?: (relativePath: string) => void;
  onOpenProjectWindow?: () => void;
  onCollapse?: () => void;
}

export function SessionSidebar({ selectedSessionId, onSelectSession, onNewSession, initialSessionId, onInitialRestoreDone, refreshKey, openSessionIds, onSessionDeleted, onBranchSession, onCloneSession, onExportSession, selectedCwd: selectedCwdProp, onCwdChange, onCollapse, onOpenProjectWindow }: Props) {
  const { t, locale } = useI18n();
  const [allSessions, setAllSessions] = useState<SessionInfo[]>([]);
  /** loadSessions 里读"当前列表是否为空"，用 ref 免掉多余的依赖重建。 */
  const allSessionsRef = useRef<SessionInfo[]>([]);
  allSessionsRef.current = allSessions;
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const loadingMoreRef = useRef(false);
  /** 已加载到的条数：刷新时按它补齐，避免用户补进来的更早历史被缩回去。 */
  const loadedDepthRef = useRef(0);
  /** 服务端给的分页游标：首页多了「每项目最新一条」，不能用列表长度当 offset。 */
  const nextOffsetRef = useRef(0);
  const hasMoreRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [animateProjectSorting, setAnimateProjectSorting] = useState(true);
  const [preferences, setPreferences] = useSidebarPreferences();
  const selectedCwd = selectedCwdProp ?? null;
  const [sessionRefreshDone, setSessionRefreshDone] = useState(false);
  const sessionRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const projectListRef = useRef<HTMLElement>(null);
  const pendingProjectRef = useRef<string | null>(null);
  const scrolledSessionRef = useRef<string | null>(null);
  /** 日期分组的展开状态，缺省只展开最新一组（今天以外的组收起来）。 */
  const [openDateGroups, setOpenDateGroups] = useState<Record<string, boolean>>({});
  /** 正在确认「删除项目」的项目；null = 对话框关闭。 */
  const [deletingProject, setDeletingProject] = useState<SidebarProject | null>(null);

  const loadSessions = useCallback(async (showLoading = false, force = false) => {
    // 只有首屏（列表还是空的）才切到"加载中"占位：刷新时把已有列表整块卸载
    // 再挂回来，就是肉眼可见的"左侧一直在刷新"。
    const blank = showLoading && allSessionsRef.current.length === 0;
    try {
      if (blank) setLoading(true);
      const page = await fetchSessionPage(0, SESSION_PAGE_SIZE, { force });
      // 刷新不能把用户补进来的更早历史缩回第一页：否则只存在于第二页之后的项目
      // 分组会「消失 → 又出现」，看起来就是侧栏在跳。只补一层，不做循环。
      let sessions = page.sessions;
      let hasMore = page.hasMore;
      let cursor = page.nextOffset ?? page.sessions.length;
      if (loadedDepthRef.current > sessions.length && hasMore) {
        const deeper = await fetchSessionPage(cursor, SESSION_PAGE_STEP, { force: true });
        const seen = new Set(sessions.map((session) => session.id));
        sessions = [...sessions, ...deeper.sessions.filter((session) => !seen.has(session.id))];
        hasMore = deeper.hasMore;
        cursor = deeper.nextOffset ?? cursor + deeper.sessions.length;
      }
      loadedDepthRef.current = sessions.length;
      nextOffsetRef.current = cursor;
      hasMoreRef.current = hasMore;
      setHasMore(hasMore);
      setAllSessions((previous) => mergeSessionList(previous, sessions));
      // 右栏 Agents 用这份快照显示 `项目 › 会话标题`，避免再拉一次会话列表。
      rememberSessionTitles(sessions);
      setError(null);
      if (!showLoading) {
        setSessionRefreshDone(true);
        if (sessionRefreshTimerRef.current) clearTimeout(sessionRefreshTimerRef.current);
        sessionRefreshTimerRef.current = setTimeout(() => setSessionRefreshDone(false), 2000);
      }
    } catch (error) {
      setError(error instanceof Error ? error.message : t("common.failed"));
    } finally {
      if (showLoading) setLoading(false);
    }
  }, [t]);

  /**
   * 手动补齐更早的历史会话（一次一页，服务端上限 200）。
   * 只有会话总数超过一页时才会出现这个按钮：绝大多数用户永远看不到它。
   */
  const loadMoreSessions = useCallback(async () => {
    if (loadingMoreRef.current || !hasMoreRef.current) return;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    try {
      const offset = nextOffsetRef.current;
      const page = await fetchSessionPage(offset, SESSION_PAGE_STEP);
      nextOffsetRef.current = page.nextOffset ?? offset + SESSION_PAGE_STEP;
      hasMoreRef.current = page.hasMore;
      setHasMore(page.hasMore);
      setAllSessions((previous) => {
        // 追加时复用已有行对象，并且只在老行没出现过的位置补新行。
        const seen = new Set(previous.map((session) => session.id));
        const appended = page.sessions.filter((session) => !seen.has(session.id));
        const merged = appended.length > 0 ? [...previous, ...appended] : previous;
        loadedDepthRef.current = merged.length;
        return merged;
      });
    } catch {
      // 追加失败不影响已渲染列表；下次滚动再试。
    } finally {
      loadingMoreRef.current = false;
      setLoadingMore(false);
    }
  }, []);

  const initialLoadDone = useRef(false);
  useEffect(() => {
    const isFirst = !initialLoadDone.current;
    initialLoadDone.current = true;
    void loadSessions(isFirst);
  }, [loadSessions, refreshKey]);

  // 先分组，再套用「重命名 / 从侧栏移除」这两项纯显示偏好。
  const projects = useMemo(() => applyProjectSettings(
    groupProjects(allSessions, [...preferences.paths, ...(selectedCwd ? [selectedCwd] : [])]),
    preferences.projectNames, preferences.hiddenProjects,
  ), [allSessions, preferences.paths, selectedCwd, preferences.projectNames, preferences.hiddenProjects]);
  /**
   * 刚添加的项目临时置顶。
   *
   * 三种排序模式下它本来就都排在后面（manual 缺 projectOrder、recent 的 modified
   * 是空串、name 按字母），列表一长就"加完看不到"，只能靠滚动兜底。这里只调
   * 本次会话的显示顺序，不改偏好、不改排序模式；用户切到别的项目就复位。
   */
  const [justAddedKey, setJustAddedKey] = useState<string | null>(null);
  const sortedProjects = useMemo(() => {
    const sorted = sortProjects(projects, preferences.sortMode, preferences.projectOrder, locale);
    if (!justAddedKey) return sorted;
    const index = sorted.findIndex((project) => project.key === justAddedKey);
    if (index <= 0) return sorted;
    return [sorted[index], ...sorted.slice(0, index), ...sorted.slice(index + 1)];
  }, [projects, preferences.sortMode, preferences.projectOrder, locale, justAddedKey]);
  useEffect(() => {
    if (!justAddedKey) return;
    if (selectedCwd && projectKey(projectRootOf(selectedCwd)) !== justAddedKey) setJustAddedKey(null);
  }, [justAddedKey, selectedCwd]);
  const visibleProjects = useMemo(() => searchProjects(sortedProjects, searchQuery), [sortedProjects, searchQuery]);
  const searching = !!searchQuery.trim();
  const activeProjectKey = selectedCwd ? projectKey(projectRootOf(selectedCwd)) : null;
  /** 最近活跃的 N 个项目默认展开，其余收进「其他项目」收纳盒。 */
  const recentKeys = useMemo(() => recentProjectKeys(sortedProjects), [sortedProjects]);
  /**
   * 日期分组与重名判断原来都在 renderProject 里现算：
   * 「每敲一个字」由 Workbench 引起的整栏重渲染都会把全部分组重建一遍
   * （外加每个项目一次 projects.some 的 O(n²)）。这里按 projects 记忆化，
   * 渲染循环只做查表。dayKey 参与依赖，跨零点后仍然重新分桶。
   */
  const dayKey = new Date().toDateString();
  const dateGroupsByProject = useMemo(() => {
    // 桶边界依赖"今天"，dayKey 只用来让缓存在跨零点后失效。
    void dayKey;
    const map = new Map<string, SessionDateGroup[]>();
    for (const project of projects) map.set(project.key, groupSessionNodesByDate(project.tree));
    return map;
  }, [projects, dayKey]);
  const duplicateNames = useMemo(() => {
    const seen = new Set<string>();
    const duplicated = new Set<string>();
    for (const project of projects) {
      if (seen.has(project.name)) duplicated.add(project.name);
      else seen.add(project.name);
    }
    return duplicated;
  }, [projects]);
  /** 稳定回调：身份不变，SessionTreeItem 的 memo 才可能命中。 */
  const handleSessionRenamed = useCallback(() => {
    invalidateSessions();
    void loadSessions(false, true);
  }, [loadSessions]);
  const handleSessionDeleted = useCallback((sessionId: string) => {
    // 先从本地列表摘掉，别等 DELETE + 全量重拉两趟往返才消失。
    setAllSessions((previous) => previous.filter((session) => session.id !== sessionId));
    onSessionDeleted?.(sessionId);
    invalidateSessions();
    void loadSessions(false, true);
  }, [loadSessions, onSessionDeleted]);
  const projectPartition = useMemo(() => partitionProjects(visibleProjects, {
    recentKeys, activeKey: activeProjectKey, expanded: preferences.expanded, autoCollapse: preferences.autoCollapse,
  }), [visibleProjects, recentKeys, activeProjectKey, preferences.expanded, preferences.autoCollapse]);
  const isExpanded = useCallback((key: string) => projectExpanded(key, {
    expanded: preferences.expanded, activeKey: activeProjectKey, recentKeys, searching, autoCollapse: preferences.autoCollapse,
  }), [preferences.expanded, preferences.autoCollapse, activeProjectKey, recentKeys, searching]);
  /**
   * 手风琴式展开：同一时刻只留一个项目展开，切换项目自动收起上一个。
   * 必须把其余项目显式记成 false —— 只删记录不够：最近活跃的项目缺省就是展开的，
   * 删掉记录等于让它立刻弹回来。
   */
  const setExpanded = useCallback((key: string, expanded: boolean) => {
    setPreferences((previous) => {
      const next: Record<string, boolean> = {};
      if (expanded) {
        for (const other of Object.keys(previous.expanded)) if (other !== key) next[other] = false;
        next[key] = true;
      } else {
        Object.assign(next, previous.expanded);
        next[key] = false;
      }
      return { ...previous, expanded: next };
    });
  }, [setPreferences]);

  /**
   * 只把某个项目展开，不动其它项目的手动展开状态。
   *
   * 手风琴（setExpanded）是给用户点项目行用的：它会把其余项目显式写成 false。
   * 加项目 / 新建会话是「顺带看一眼新目标」，不该顺手把用户展开的项目全收起来。
   */
  const revealProject = useCallback((key: string) => {
    setPreferences((previous) => (previous.expanded[key] === true
      ? previous
      : { ...previous, expanded: { ...previous.expanded, [key]: true } }));
  }, [setPreferences]);

  const addProject = useCallback((cwd: string) => {
    // 偏好里的 key 一律是「项目根」：分组用 projectRootOf，隐藏 / 展开 / 排序也必须
    // 用同一把尺子，否则移除一个 UUID 目录后再看它所属的项目就是另一个 key。
    const root = projectRootOf(cwd);
    const key = projectKey(root);
    pendingProjectRef.current = key;
    // 搜索框里还留着上一轮的关键词时，新加的项目会被过滤掉——「加完看不到」的
    // 一条纯前端路径。和 newSession 一样，加项目就先清空搜索。
    setSearchQuery("");
    setJustAddedKey(key);
    setPreferences((previous) => addProjectPathToPreferences(previous, root));
    revealProject(key);
    // 加完就切到它：否则「新建会话」还是落在上一个项目里，用户得再点一次项目行。
    onCwdChange?.(root);
  }, [onCwdChange, revealProject, setPreferences]);

  /** 项目改名只写显示层偏好；改成文件夹原名（或清空）就删掉这条覆盖。 */
  const renameProject = useCallback((project: SidebarProject, name: string) => {
    const trimmed = name.trim();
    setPreferences((previous) => {
      const projectNames = { ...previous.projectNames };
      if (!trimmed || trimmed === projectName(project.cwd)) delete projectNames[project.key];
      else projectNames[project.key] = trimmed;
      return { ...previous, projectNames };
    });
  }, [setPreferences]);

  /** 从侧栏移除：只记 key，不删会话、不动磁盘目录，重新添加目录即可恢复。 */
  const removeProject = useCallback((project: SidebarProject) => {
    setPreferences((previous) => ({
      ...previous,
      // 同一项目根的目录一并从列表里摘掉：只记 hiddenProjects 的话 paths 会一直
      // 累积，移除过的目录换个写法再加回来仍是同一个 key，行为读起来会自相矛盾。
      paths: previous.paths.filter((path) => projectKey(projectRootOf(path)) !== project.key),
      hiddenProjects: previous.hiddenProjects.includes(project.key) ? previous.hiddenProjects : [...previous.hiddenProjects, project.key],
      projectOrder: previous.projectOrder.filter((key) => key !== project.key),
    }));
  }, [setPreferences]);

  /**
   * 删除项目：连对话历史一起处理（确认框里已经让用户选了归档还是永久删除）。
   *
   * 偏好里所有"同一个项目根"的痕迹都要清掉——只删历史却留下一个 0 会话的项目行，
   * 又是一个"移除了还看得见"。也刻意**不**写 hiddenProjects：项目消失的原因应该是
   * 数据没了，而不是被永久拉黑（拉黑表还得和归并根保持同源，容易再次分叉）。
   */
  const deleteProject = useCallback(async (project: SidebarProject, mode: ProjectDeleteMode) => {
    const response = await fetch("/api/sessions/project", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd: project.cwd, mode }),
    });
    if (!response.ok) throw new Error(`${response.status} ${await response.text().catch(() => "")}`.trim());
    const payload = (await response.json()) as { deleted?: string[] };
    setPreferences((previous) => {
      const key = project.key;
      const sameRoot = (path: string) => projectKey(projectRootOf(path)) !== key;
      const projectNames = { ...previous.projectNames };
      delete projectNames[key];
      const expanded = { ...previous.expanded };
      delete expanded[key];
      return {
        ...previous,
        paths: previous.paths.filter(sameRoot),
        projectNames,
        expanded,
        projectOrder: previous.projectOrder.filter((orderKey) => orderKey !== key),
        hiddenProjects: previous.hiddenProjects.filter((hidden) => hidden !== key),
      };
    });
    for (const sessionId of payload.deleted ?? []) onSessionDeleted?.(sessionId);
    invalidateSessions();
    void loadSessions(false, true);
  }, [loadSessions, onSessionDeleted, setPreferences]);

  const newSession = useCallback((cwd: string) => {
    setSearchQuery("");
    revealProject(projectKey(projectRootOf(cwd)));
    onNewSession?.("", cwd);
  }, [onNewSession, revealProject]);

  // Reveal a restored URL or fork once; refresh must respect manual collapse.
  const revealedSessionRef = useRef<string | null>(null);
  useEffect(() => {
    if (!selectedSessionId || revealedSessionRef.current === selectedSessionId) return;
    const session = allSessions.find((item) => item.id === selectedSessionId);
    if (!session) return;
    revealedSessionRef.current = selectedSessionId;
    setExpanded(projectKey(projectRootOf(session.cwd)), true);
  }, [selectedSessionId, allSessions, setExpanded]);

  const restoredRef = useRef(false);
  useEffect(() => {
    if (loading || error) return;
    if (initialSessionId && !restoredRef.current) {
      restoredRef.current = true;
      if (selectedSessionId === initialSessionId) return;
      const target = allSessions.find((session) => session.id === initialSessionId);
      if (target) {
        onSelectSession(target, true);
        return;
      }
      onInitialRestoreDone?.();
    }
    if (selectedCwd === null && projects[0]?.cwd) onCwdChange?.(projects[0].cwd);
  }, [loading, error, allSessions, projects, selectedCwd, initialSessionId, selectedSessionId, onCwdChange, onSelectSession, onInitialRestoreDone]);

  useEffect(() => {
    const list = projectListRef.current;
    if (!list) return;
    if (pendingProjectRef.current) {
      const project = [...list.querySelectorAll<HTMLElement>(".sidebar-project")]
        .find((element) => element.dataset.projectKey === pendingProjectRef.current);
      if (project) {
        project.querySelector(".sidebar-project-row")?.scrollIntoView({ block: "nearest" });
        pendingProjectRef.current = null;
      }
    }
    if (selectedSessionId && scrolledSessionRef.current !== selectedSessionId) {
      const selected = list.querySelector<HTMLElement>(".sidebar-session-row[data-selected]");
      if (selected?.getClientRects().length) {
        selected.scrollIntoView({ block: "nearest" });
        scrolledSessionRef.current = selectedSessionId;
      }
    }
  }, [projects, preferences.expanded, selectedSessionId]);

  /** 项目行渲染：常规区和「其他项目」收纳盒共用，避免两处行为分叉。 */
  const renderProject = (project: SidebarProject, dragHandle: ReactNode, dragging: boolean) => {
    // 分组永远是全量的：折叠头的计数和点开后的内容同源。所以这里没有
    // 「显示全部」这种会改变可见集合的按钮，也没有「点开是空的」这种状态。
    const dateGroups = dateGroupsByProject.get(project.key) ?? EMPTY_DATE_GROUPS;
    return (
      <ProjectGroup project={project} dragHandle={dragHandle} dragging={dragging} expanded={isExpanded(project.key)} active={project.key === activeProjectKey} duplicateName={duplicateNames.has(project.name)} onToggle={(expanded) => {
        if (searching) setSearchQuery("");
        setExpanded(project.key, expanded);
      }} onNewSession={() => newSession(project.cwd)} onRename={(name) => renameProject(project, name)} onRemove={() => removeProject(project)} onDeleteProject={() => setDeletingProject(project)}>
        {project.sessions.length === 0 && <button className="sidebar-empty-project" onClick={() => newSession(project.cwd)}>{t("sidebar.startFirstSession")}<SidebarIcon name="plus" size={13} /></button>}
        {dateGroups.map((group) => {
          // 搜索、选中项所在组强制展开；其余按「今天/昨天默认开，其它默认收」。
          const open = searching
            || dateGroupContainsSession(group.nodes, selectedSessionId)
            || dateGroupOpen(openDateGroups, project.key, group.bucket, dateGroupOpenByDefault(group.bucket));
          const label = formatDateBucketLabel(group.bucket, locale)
            ?? (group.bucket === "today" ? t("sidebar.date.today")
              : group.bucket === "yesterday" ? t("sidebar.date.yesterday")
                : group.bucket === "week" ? t("sidebar.date.week")
                  : t("sidebar.date.unknown"));
          return (
            <div key={group.bucket} className="sidebar-date-group-wrap">
              <button type="button" className="sidebar-date-group sidebar-date-group-toggle" aria-expanded={open} onClick={() => setOpenDateGroups((previous) => ({ ...previous, [dateGroupStateKey(project.key, group.bucket)]: !open }))}>
                <SidebarIcon name="chevron" size={9} className="sidebar-project-chevron" style={{ transform: open ? "rotate(90deg)" : undefined }} />
                <span>{label}</span>
                <span className="sidebar-date-group-count">{group.count}</span>
              </button>
              {open && group.nodes.map((node) => <SessionTreeItem key={node.session.id} node={node} selectedSessionId={selectedSessionId} onSelectSession={onSelectSession} onRenamed={handleSessionRenamed} onSessionDeleted={handleSessionDeleted} onBranchSession={onBranchSession} onCloneSession={onCloneSession} onExportSession={onExportSession} depth={0} searching={searching} openSessionIds={openSessionIds} />)}
            </div>
          );
        })}
      </ProjectGroup>
    );
  };

  useEffect(() => () => {
    if (sessionRefreshTimerRef.current) clearTimeout(sessionRefreshTimerRef.current);
  }, []);

  return (
    <div className="sidebar-workspace">
      <SidebarHeader selectedCwd={selectedCwd ?? projects[0]?.cwd ?? null} onNewSession={newSession} onAddProject={addProject} onOpenProjectWindow={onOpenProjectWindow} loadSessions={loadSessions} sessionRefreshDone={sessionRefreshDone} searchQuery={searchQuery} onSearchQueryChange={setSearchQuery} sortMode={preferences.sortMode} onCollapse={onCollapse} onSortModeChange={(sortMode, animate) => {
        setAnimateProjectSorting(animate);
        setPreferences((previous) => ({ ...previous, sortMode }));
      }} />
      <nav ref={projectListRef} className="sidebar-project-list scrollbar-none" aria-label={t("sidebar.projects")} aria-busy={loading}>
        {/* 内容搜索：标题搜不到但记得原话时用它（Host → MCP 侧件）。 */}
        <ContentMatches query={searchQuery} onOpen={(session) => onSelectSession(session, true)} />
        {loading && <div className="sidebar-empty" role="status">{t("common.loading")}</div>}
        {/* 刷新失败只提示、不清空已有项目；带一键重试 */}
        {error && (
          <div className="sidebar-empty text-danger" role="status">
            <ErrorNotice message={error} fallback={t("settings.dev.waitingEngine")} />
            <button
              type="button"
              onClick={() => {
                invalidateSessions();
                void loadSessions(true, true);
              }}
              className="sidebar-retry-button"
            >
              {t("chat.retry")}
            </button>
          </div>
        )}
        {!loading && visibleProjects.length === 0 && <div className="sidebar-empty" role="status">{t(searching ? "sidebar.noSearchResults" : "sidebar.noProjects")}</div>}
        <SidebarErrorBoundary onRetry={() => void loadSessions()}>
        <SortableProjects projects={projectPartition.main} disabled={searching || loading} animateChanges={animateProjectSorting && !searching} listRef={projectListRef} onReorder={(order) => {
          // 收纳盒里的项目不参与拖拽，排完接回末尾，避免手动排序丢掉它们的键。
          const asideKeys = projectPartition.aside.map((project) => project.key);
          setPreferences((previous) => ({ ...previous, sortMode: "manual", projectOrder: [...order, ...asideKeys] }));
        }} renderProject={renderProject} />
        {projectPartition.aside.length > 0 && (
          <div className="sidebar-project-aside">
            <button
              type="button"
              className="sidebar-date-group sidebar-aside-toggle"
              aria-expanded={preferences.projectAsideOpen}
              onClick={() => setPreferences((previous) => ({ ...previous, projectAsideOpen: !previous.projectAsideOpen }))}
            >
              <SidebarIcon name="chevron" size={10} className="sidebar-project-chevron" style={{ transform: preferences.projectAsideOpen ? "rotate(90deg)" : undefined }} />
              <span>{t("sidebar.otherProjects")}</span>
              {/* 带单位：项目行右侧的数字是会话数，这里若也是裸数字，两处会被读成同一个量度。 */}
              <span className="sidebar-project-count">{t("sidebar.projectCountItems", { count: projectPartition.aside.length })}</span>
            </button>
            {preferences.projectAsideOpen && projectPartition.aside.map((project) => (
              <div key={project.key} className="sidebar-project-aside-item">{renderProject(project, null, false)}</div>
            ))}
          </div>
        )}
        </SidebarErrorBoundary>
        {hasMore && !searching && !loading && (
          <button
            type="button"
            onClick={() => void loadMoreSessions()}
            disabled={loadingMore}
            className="sidebar-empty-project"
          >
            {loadingMore ? t("common.loading") : t("sidebar.loadOlderSessions")}
          </button>
        )}
      </nav>
      {deletingProject && (
        <DeleteProjectDialog
          project={deletingProject}
          onCancel={() => setDeletingProject(null)}
          onConfirm={async (mode) => {
            await deleteProject(deletingProject, mode);
            setDeletingProject(null);
          }}
        />
      )}
    </div>
  );
}
