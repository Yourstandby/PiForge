"use client";

import { memo, startTransition, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SessionInfo } from "@/lib/types";
import { fetchSessions, invalidateSessions } from "@/lib/sessions-cache";
import { sessionScope } from "@/lib/session-scope";
import { parseCwdParam } from "@/lib/project-window";
import { Bot, CircleHelp, Puzzle, Settings } from "lucide-react";
import { UsageDashboard } from "./UsageDashboard";
import { getElectronApi } from "@/lib/electron-api";
import { resolveForkedSession } from "@/lib/fork-session-wait";
import { buildProjectWindowPath, resolveInitialView } from "@/lib/project-window";
import { addSidebarProjectPath } from "@/lib/sidebar-projects-api";
import { useConfigHotReload } from "@/hooks/useConfigHotReload";
import { forgetTabCollaboration, useTabCollaboration } from "@/hooks/useAgentCollaboration";
import { forgetCollabUi, patchCollabUi } from "@/hooks/useCollabUiMemory";
import { releaseReservedSession, reservedSessionInfo, reserveSession } from "@/lib/session-reserve";
import { sendCollabLane } from "@/lib/collab/dispatch";
import type { CollaborationMode } from "./CollabModeToggle";
import { useDismissOnOutsideClick } from "@/hooks/useDismissOnOutsideClick";
import { ChatSurface } from "./ChatSurface";
import { CollabSurface } from "./collab/CollabSurface";
import { FilePanel } from "./FilePanel";
import { SessionExportModal } from "./SessionExportModal";
import { ReleaseNotesCard } from "./ReleaseNotesCard";
import { SessionSidebar } from "./SessionSidebar";
import { SessionTabBar, type SessionTabStatus } from "./SessionTabBar";
import { buildLoopPrompt } from "@/lib/loop-prompt";
import { effectiveLoopTier, getLoopTierFor } from "@/lib/loop-tier";
import { useLoopEnabled } from "@/hooks/useLoopEnabled";
import { sendAgentCommand } from "@/lib/agent-client";
import { moveTabGrouped, projectKeyOf, type TabDropSide } from "@/lib/tab-order";
import { SettingsCenter, type SettingsTab } from "./SettingsCenter";
import { ApplyCodeModal } from "./ApplyCodeModal";
import type { TranslationKey } from "@/lib/i18n";
import { useI18n } from "./I18nProvider";
import type { FloatingFileTarget } from "./FloatingFileViewer";
import { HelpModal } from "./HelpModal";
import { TitleBar } from "./TitleBar";
import { NotificationCenter, type DoneTaskItem } from "./NotificationCenter";
import type { AgentRailDoneEvent } from "./AgentRailPanel";
import { projectNameOf } from "@/lib/agent-rail";
import { getSessionTitleEntry } from "@/lib/session-titles";

/** 上次使用的项目目录：决定首屏能否跳过等待会话列表 */
const LAST_CWD_KEY = "piforge.lastCwd";

function byModifiedDesc(a: SessionInfo, b: SessionInfo): number {
  return new Date(b.modified).getTime() - new Date(a.modified).getTime();
}

type SettingsModal = SettingsTab | null;

const SETTINGS_LAST_TAB_KEY = "piforge.settings.lastTab";
/** 上次看的设置页；没有/读不到就返回 null，由调用方兜底。 */
function lastSettingsTab(): SettingsModal {
  try {
    return (window.localStorage.getItem(SETTINGS_LAST_TAB_KEY) as SettingsModal) ?? null;
  } catch {
    return null;
  }
}

const MIN_RIGHT_PANEL_WIDTH = 280;
const MAX_RIGHT_PANEL_WIDTH = 800;
/** 左侧会话栏展开时的固定宽度（SessionSidebar w-[260px]）。 */
const LEFT_SIDEBAR_WIDTH = 260;
/** 聊天区最小可用宽度：右侧面板拉到这里就卡住，不再把聊天区挤窄。 */
const MIN_CHAT_WIDTH = 560;
/**
 * 窄视口阈值。低于它时左栏(260) + 聊天区(560) + 右栏(280) 已放不下，
 * 三个固定宽度会互相重叠成一坨（内置浏览器里预览本应用就是这个宽度）。
 * 因此改用浮层侧栏：聊天区独占宽度，侧栏按需覆盖在上面。
 */
const COMPACT_BREAKPOINT = 1080;
/** 浮层侧栏的最小宽度。 */
const COMPACT_PANEL_MIN_WIDTH = 320;
const RIGHT_PANEL_WIDTH_KEY = "piforge.rightPanelWidth";

/** 当前视口 / 侧边栏状态下，右侧面板允许的最大宽度。 */
function maxRightPanelWidth(viewportWidth: number, leftSidebarOpen: boolean): number {
  const available = Math.max(
    0,
    viewportWidth - (leftSidebarOpen ? LEFT_SIDEBAR_WIDTH : 0),
  );
  return Math.max(
    MIN_RIGHT_PANEL_WIDTH,
    Math.min(MAX_RIGHT_PANEL_WIDTH, Math.round(available - MIN_CHAT_WIDTH)),
  );
}

function clampRightPanelWidth(
  width: number,
  viewportWidth: number,
  leftSidebarOpen: boolean,
): number {
  const max = maxRightPanelWidth(viewportWidth, leftSidebarOpen);
  return Math.min(max, Math.max(MIN_RIGHT_PANEL_WIDTH, Math.round(width)));
}

/**
 * One open chat tab. `key` is stable for the tab's lifetime (even when a
 * not-yet-created session adopts a real session id), so the mounted
 * ChatSurface never remounts and streaming state is preserved.
 */
interface ChatTab {
  key: string;
  title: string;
  session: SessionInfo | null;
  newSessionCwd: string | null;
  /** localStorage bucket for the composer draft. */
  draftKey: string;
}

let tabSeq = 0;

function tabTitle(
  session: SessionInfo | null,
  t: (key: TranslationKey, values?: Record<string, string | number>) => string,
): string {
  if (!session) return t("workbench.newSessionTitle");
  const name = session.name?.trim();
  if (name) return name;
  const first = session.firstMessage?.replace(/\s+/g, " ").trim();
  if (first) return first.length > 48 ? `${first.slice(0, 47)}…` : first;
  return t("workbench.untitledSession");
}

function draftKeyFor(session: SessionInfo | null, newSessionCwd: string | null): string {
  return session ? `session:${session.id}` : `new:${newSessionCwd ?? ""}`;
}

function readStoredDraft(draftKey: string): string {
  if (typeof window === "undefined") return "";
  try {
    return window.localStorage.getItem(`piforge.draft:${draftKey}`) ?? "";
  } catch {
    return "";
  }
}

function makeTab(
  session: SessionInfo | null,
  newSessionCwd: string | null,
  t: (key: TranslationKey, values?: Record<string, string | number>) => string,
): ChatTab {
  tabSeq += 1;
  return {
    key: `tab-${tabSeq}`,
    title: tabTitle(session, t),
    session,
    newSessionCwd,
    draftKey: draftKeyFor(session, newSessionCwd),
  };
}

/** Memoized so typing in one tab never re-renders the others. */
const ChatPane = memo(ChatSurface);
/**
 * 左栏 / 右栏都是「交互一次才该变」的重组件：打字时 Workbench 每次 keystroke
 * 都会重渲染，没包 memo 就会连带把侧栏全部会话行、文件树、打开的代码视图
 * 一起 diff 一遍（这是「打字卡、点会话卡、切面板卡」的共同根因）。
 */
const SidebarPane = memo(SessionSidebar);
const RightPanelPane = memo(FilePanel);

interface PaneHandlers {
  onDraftChange: (value: string) => void;
  /** 面板把自己的发送函数交上来（Loop 按钮走它）。 */
  onRegisterSend: (send: ((text: string) => void) | null) => void;
  onSessionCreated: (session: SessionInfo) => void;
  onNewSession: () => void;
  onActivityChange: (activity: "idle" | "running" | "waiting", summary?: string) => void;
}

export function Workbench() {
  const [tabs, setTabs] = useState<ChatTab[]>([]);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  /**
   * 右上角「单 Agent / 协作」按标签存（见 hooks/useAgentCollaboration）：
   * 切标签各自保留选择，关标签即丢弃，不写 localStorage。
   */
  const [collabEnabled, setCollabEnabled] = useTabCollaboration(activeKey);
  const collabMode: CollaborationMode = collabEnabled ? "collab" : "single";
  /** 协作模式 = 右半边整块换成协作界面（不是多开一个标签）。 */
  const collabSurface = collabMode === "collab";
  /** 给稳定回调读最新值：打开文件时要判断"当前是不是协作界面"。 */
  const collabSurfaceRef = useRef(collabSurface);
  collabSurfaceRef.current = collabSurface;
  /**
   * 协作模式下的「占位会话」。
   *
   * 黑板 / 派活 / board 事件流全按 sessionId 索引，而新标签页在第一条消息之前
   * 没有 id —— 以前只能干等首条 prompt 顺手建会话。切到协作的那一刻就向 host
   * 预留一个空会话（lib/session-reserve），拿到 id 后一切按普通会话走。
   *
   * 这里只放两个 ref 转发：真正实现要读 tabsRef / activeCwd / handleSessionCreated，
   * 它们在下面才声明。
   */
  const ensureCollabSessionRef = useRef<() => void>(() => undefined);
  const releaseCollabSessionRef = useRef<(key: string) => void>(() => undefined);
  /**
   * 退出协作界面时把泳道收回单 Agent。
   *
   * 推的那一半在 CollabSurface 里（进协作界面即跟随切协作泳道），这里只管收：
   * 漏掉这一步代价很大 —— 界面已经回到普通聊天，会话的工具集却还停在协作泳道的
   * 裁剪结果上，表现就是「明明在单 Agent 界面，Director 却写不了文件」。
   */
  const releaseCollabLaneRef = useRef<() => void>(() => undefined);
  /** 正在预留会话的标签（画等待态用；null = 没有进行中的预留）。 */
  const [reservingTabKey, setReservingTabKey] = useState<string | null>(null);
  /** 预留失败的原因（按标签）：失败必须可见，否则和「压根没点过」长得一模一样。 */
  const [reserveFailure, setReserveFailure] = useState<{ key: string; message: string } | null>(
    null,
  );
  const handleCollaborationChange = useCallback(
    (next: CollaborationMode) => {
      setCollabEnabled(next === "collab");
      /**
       * 这里**不要**碰 rightPanelOpen。
       *
       * 协作模式是把中栏切成「聊天 | 任务流」，右栏宽度被强制归零（见下面
       * `rightPanelOpen && !collabSurface ? width : 0`）—— 收敛时打开右栏在协作界面里
       * 一个像素都看不见，唯一的效果是退出协作时它突然弹出来，看起来像"默认打开右栏"。
       * 右栏是单 Agent 视图的设置，协作没有理由改它：进之前收着，回来就该还是收着。
       */
      if (next === "collab") {
        /**
         * 从标签栏重新进协作 = 重新回到默认值：清掉上一次停留里手动选的泳道，
         * 否则「进协作就是协作泳道」会被一个几小时前的选择永久压制。
         */
        if (activeKeyRef.current) patchCollabUi(activeKeyRef.current, { lane: null });
        ensureCollabSessionRef.current();
        return;
      }
      releaseCollabLaneRef.current();
    },
    [setCollabEnabled],
  );
  // Composer drafts per tab key; persisted to localStorage by draftKey.
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const tabsRef = useRef<ChatTab[]>([]);
  const activeKeyRef = useRef<string | null>(null);
  /** 草稿的实时镜像：给 @ 提及这类稳定回调读取，避免它们因为 drafts 变化而换身份。 */
  const draftsRef = useRef<Record<string, string>>(drafts);
  draftsRef.current = drafts;
  const [cwd, setCwd] = useState<string | null>(null);
  const [openFile, setOpenFile] = useState<FloatingFileTarget | null>(null);
  // Bumped after an applied code block so the floating viewer refetches.
  const [fileViewerRefreshKey, setFileViewerRefreshKey] = useState(0);
  const [applyRequest, setApplyRequest] = useState<{
    code: string;
    language?: string;
    target: FloatingFileTarget;
  } | null>(null);
  const [gitTabSignal, setGitTabSignal] = useState(0);
  /** 聊天里的文件链接：右栏打开文件的同时把文件树定位过去（nonce 让同路径重复点击也生效）。 */
  const [fileReveal, setFileReveal] = useState<{ path: string; nonce: number } | null>(null);
  // Bumped when the models modal closes so a freshly added provider shows up
  // in the model picker without remounting the session.
  const [modelsVersion, setModelsVersion] = useState(0);
  // Sidebar refetch trigger (fork / delete / new session).
  const [sessionsVersion, setSessionsVersion] = useState(0);
  const { t, locale } = useI18n();
  const [settingsModal, setSettingsModal] = useState<SettingsModal>(null);
  // 底栏徽章（SystemStatusMenu）只管展示，真正选版本在设置页：用事件请它开。
  useEffect(() => {
    const open = (event: Event) => {
      const tab = (event as CustomEvent<{ tab?: SettingsModal }>).detail?.tab;
      setSettingsModal(tab ?? lastSettingsTab() ?? "general");
    };
    window.addEventListener("piforge:open-settings", open);
    return () => window.removeEventListener("piforge:open-settings", open);
  }, []);
  const [helpOpen, setHelpOpen] = useState(false);
  const [usageOpen, setUsageOpen] = useState(false);
  const [leftSidebarOpen, setLeftSidebarOpen] = useState(true);
  const [rightPanelOpen, setRightPanelOpen] = useState(true);
  const [rightPanelWidth, setRightPanelWidth] = useState(560);
  /** 视口宽度：SSR/首帧与服务端保持一致，挂载后再同步真实值。 */
  const [viewportWidth, setViewportWidth] = useState(1440);
  const [rightPanelResizing, setRightPanelResizing] = useState(false);
  const rightPanelDragRef = useRef<{ startX: number; startWidth: number } | null>(null);

  // 右侧面板宽度夹紧：受视口宽度 + 左侧栏展开状态约束，
  // 保证聊天区永远 >= MIN_CHAT_WIDTH，拖拽到临界点就卡住。
  const clampPanelWidth = useCallback(
    (width: number) =>
      clampRightPanelWidth(
        width,
        typeof window === "undefined" ? 1440 : window.innerWidth,
        leftSidebarOpen,
      ),
    [leftSidebarOpen],
  );

  // Responsive default + persisted user width.
  useEffect(() => {
    let saved: number | null = null;
    try {
      const raw = window.localStorage.getItem(RIGHT_PANEL_WIDTH_KEY);
      const parsed = raw ? Number(raw) : NaN;
      if (Number.isFinite(parsed) && parsed > 0) saved = parsed;
    } catch {
      // storage disabled
    }
    const fallback = Math.min(800, Math.max(400, Math.round(window.innerWidth * 0.36)));
    setRightPanelWidth(clampRightPanelWidth(saved ?? fallback, window.innerWidth, true));
  }, []);

  // Re-clamp when the window shrinks or the left sidebar is toggled:
  // the chat column must never be squeezed below MIN_CHAT_WIDTH.
  useEffect(() => {
    const reclamp = () => {
      setViewportWidth(window.innerWidth);
      setRightPanelWidth((current) => clampPanelWidth(current));
    };
    reclamp();
    window.addEventListener("resize", reclamp);
    return () => window.removeEventListener("resize", reclamp);
  }, [clampPanelWidth]);

  // 窄视口（窗口缩小，或在内置浏览器里预览本应用）首次挂载时只留聊天区。
  useEffect(() => {
    if (window.innerWidth <= COMPACT_BREAKPOINT) {
      setLeftSidebarOpen(false);
      setRightPanelOpen(false);
    }
  }, []);

  // 右侧面板标签：左侧边栏底部的「插件 / Agents」与对话里的仓库卡都用它打开对应视图。
  const openPanelTab = useCallback((tab: "plugins" | "agents" | "files" | "git" | "terminal" | "browser") => {
    setRightPanelOpen(true);
    window.dispatchEvent(new CustomEvent("piforge:panel-tab", { detail: tab }));
  }, []);

  /**
   * 任意组件（比如仓库悬浮卡）想"打开并切到某个面板"时派发这个事件即可，
   * 免得为了一个按钮把 setRightPanelOpen 从 Workbench 一层层传下去。
   */
  useEffect(() => {
    const onOpen = (event: Event) => {
      const tab = (event as CustomEvent<string>).detail;
      if (tab) openPanelTab(tab as "files" | "git" | "terminal" | "browser");
    };
    window.addEventListener("piforge:panel-open", onOpen);
    return () => window.removeEventListener("piforge:panel-open", onOpen);
  }, [openPanelTab]);

  const startRightPanelResize = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      event.preventDefault();
      rightPanelDragRef.current = { startX: event.clientX, startWidth: rightPanelWidth };
      setRightPanelResizing(true);
      document.body.style.userSelect = "none";
      document.body.style.cursor = "col-resize";
      event.currentTarget.setPointerCapture(event.pointerId);
    },
    [rightPanelWidth],
  );

  const moveRightPanelResize = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const drag = rightPanelDragRef.current;
      if (!drag) return;
      setRightPanelWidth(
        clampPanelWidth(drag.startWidth + drag.startX - event.clientX),
      );
    },
    [clampPanelWidth],
  );

  const endRightPanelResize = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const drag = rightPanelDragRef.current;
      if (!drag) return;
      rightPanelDragRef.current = null;
      const finalWidth = clampPanelWidth(drag.startWidth + drag.startX - event.clientX);
      setRightPanelWidth(finalWidth);
      setRightPanelResizing(false);
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
      try {
        event.currentTarget.releasePointerCapture(event.pointerId);
      } catch {
        // pointer already released
      }
      try {
        window.localStorage.setItem(RIGHT_PANEL_WIDTH_KEY, String(finalWidth));
      } catch {
        // storage disabled
      }
    },
    [clampPanelWidth],
  );

  // ~/.pi/agent edits (models.json, auth.json, extensions, skills) are picked
  // up live: bump the model list key and refresh sessions without a restart.
  useConfigHotReload(() => {
    setModelsVersion((version) => version + 1);
    setSessionsVersion((version) => version + 1);
  });
  const [exportSessionId, setExportSessionId] = useState<string | null>(null);
  const [projectError, setProjectError] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const settingsMenuRef = useRef<HTMLDivElement | null>(null);
  // 点开设置后，点侧栏别处 / 按 Esc 自动收起（齿轮自身在容器内，仍是切换语义）。
  useDismissOnOutsideClick(settingsMenuRef, menuOpen, () => setMenuOpen(false));

  // ------------------------------------------------------------------ tabs
  const activeTab = useMemo(
    () => tabs.find((tab) => tab.key === activeKey) ?? null,
    [tabs, activeKey],
  );
  const activeCwd = activeTab?.session?.cwd ?? activeTab?.newSessionCwd ?? cwd;

  // 项目隔离：把「当前项目」上报给 Host（隔离开启时它就是唯一放行的目录）。
  // 关着时这次上报不产生任何限制，只是让 Host 记住上下文。
  useEffect(() => {
    if (!activeCwd) return;
    void fetch("/api/files/scope", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd: activeCwd }),
    }).catch(() => {});
  }, [activeCwd]);

  // Switching tabs must re-read the tree even when two tabs share a cwd (an
  // agent may have changed files in between).
  const [explorerRefreshKey, setExplorerRefreshKey] = useState(0);
  useEffect(() => {
    setExplorerRefreshKey((value) => value + 1);
  }, [activeKey]);

  const commitTabs = useCallback((next: ChatTab[]) => {
    // 同一 key 出现两次会让两个 pane 同时被判定为「活动」→ 并排渲染两份界面。
    // 这里做一次去重（后者覆盖前者的位置），从源头保证一个 key 只对应一个视图。
    const seen = new Set<string>();
    const deduped: ChatTab[] = [];
    for (const tab of next) {
      if (seen.has(tab.key)) continue;
      seen.add(tab.key);
      deduped.push(tab);
    }
    tabsRef.current = deduped;
    setTabs(deduped);
  }, []);

  /**
   * 切换界面语言后重新推导标签标题。
   *
   * `ChatTab.title` 是创建那一刻用当时的 `t` 算好存下的字符串；而
   * I18nProvider 首帧 `locale = DEFAULT_LOCALE("en")`，要等挂载后的 effect
   * 读到 localStorage 才切到 zh-CN。于是首屏建出来的标签标题被永久写成
   * "New session" / "Untitled session"，面包屑上就不再跟着语言走。
   */
  useEffect(() => {
    const next = tabsRef.current.map((tab) => {
      // 只重算「占位标题」（没有会话 / 会话还没有名字和首句）。
      // 已用会话名或首句的标题保持原样：tab.session 里可能是旧的会话快照，
      // 重算会把后台自动命名的结果倒回去。
      const session = tab.session;
      if (session && (session.name?.trim() || session.firstMessage?.trim())) return tab;
      const title = session ? t("workbench.untitledSession") : t("workbench.newSessionTitle");
      return title === tab.title ? tab : { ...tab, title };
    });
    if (next.some((tab, index) => tab !== tabsRef.current[index])) commitTabs(next);
  }, [locale, t, commitTabs]);

  /**
   * 拖动排序：只换标签顺序，不动任何 tab 对象。
   *
   * 每个 tab 的身份（key）没变，所以 ChatSurface 不重新挂载：草稿、流、滚动位置、
   * 协作选择全都原地保留，活动标签也不会因为拖动而切走。
   */
  const reorderTabs = useCallback(
    (fromKey: string, toKey: string, side: TabDropSide) => {
      // 同项目内调单个标签，跨项目拖动整组（归属由会话 cwd 决定，不能换组）
      const next = moveTabGrouped(
        tabsRef.current,
        (tab) => projectKeyOf(tab.session?.cwd ?? tab.newSessionCwd),
        fromKey,
        toKey,
        side,
      );
      const changed = next.some((tab, index) => tab !== tabsRef.current[index]);
      if (!changed) return;
      commitTabs(next);
    },
    [commitTabs],
  );

  const activateTab = useCallback((key: string) => {
    activeKeyRef.current = key;
    // ⚠️ activeKey 必须同步提交，绝不能放进 transition。
    // 历史实现把 setActiveKey 包在 startTransition 里（想避免切会话时的长任务卡顿），
    // 但标签页是一直挂载、只切 display 的，切换本身很便宜；而 Agent 流式输出会持续
    // 产生紧急更新，不断打断这条 transition，导致它长时间无法提交 —— 表现就是
    // 「点标签/点侧栏会话完全没反应」，且不报错、Ctrl+R 也复现。
    // 现在：activeKey 走普通紧急 setState（不在 transition 里，就不会被流式更新打断），
    // activeKeyRef 供回调内同步读；只有「已读标记」这种纯装饰状态留在 transition。
    // 不用 flushSync：它在 useEffect / commit 阶段里会被 React 拒绝并报
    // "flushSync was called from inside a lifecycle method"，而这里并不需要强制刷新。
    setActiveKey(key);
    startTransition(() => {
      // 切回前台即视为已读，清掉「后台已完成」绿点
      setTabActivity((previous) =>
        previous[key]?.done
          ? {
              ...previous,
              [key]: { ...previous[key], done: false, doneAt: undefined, summary: undefined },
            }
          : previous,
      );
    });
  }, []);

  /** Ctrl+Tab / Ctrl+Shift+Tab: cycle through the open session tabs. */
  const cycleTab = useCallback(
    (direction: 1 | -1) => {
      const list = tabsRef.current;
      if (list.length < 2) return;
      const current = list.findIndex((tab) => tab.key === activeKeyRef.current);
      if (current === -1) return;
      const next = list[(current + direction + list.length) % list.length];
      if (next) activateTab(next.key);
    },
    [activateTab],
  );

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
      // Ctrl/Cmd+B：折叠 / 展开左侧栏（万一误触折叠后也能一键回来）
      if (event.key.toLowerCase() === "b" && !event.shiftKey) {
        event.preventDefault();
        setLeftSidebarOpen((open) => !open);
        return;
      }
      // Ctrl/Cmd+,：桌面软件的「打开设置」约定键
      if (event.key === "," && !event.shiftKey) {
        event.preventDefault();
        setSettingsModal((open) => open ?? lastSettingsTab() ?? "general");
        return;
      }
      if (event.key !== "Tab") return;
      event.preventDefault();
      cycleTab(event.shiftKey ? -1 : 1);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [cycleTab]);

  /**
   * 草稿落盘改成空闲合并写：以前每次 keystroke 都同步 localStorage.setItem
   * （一次磁盘 IO），输入越快越堵主线程。现在 400ms 内的连续输入只写一次。
   */
  const pendingDraftsRef = useRef(new Map<string, string>());
  const draftFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flushDrafts = useCallback(() => {
    if (draftFlushTimerRef.current) {
      clearTimeout(draftFlushTimerRef.current);
      draftFlushTimerRef.current = null;
    }
    const pending = pendingDraftsRef.current;
    if (pending.size === 0) return;
    pendingDraftsRef.current = new Map();
    for (const [draftKey, value] of pending) {
      try {
        if (value) window.localStorage.setItem(`piforge.draft:${draftKey}`, value);
        else window.localStorage.removeItem(`piforge.draft:${draftKey}`);
      } catch {
        // storage disabled: draft still works for this mount
      }
    }
  }, []);
  const rememberDraft = useCallback((draftKey: string, value: string) => {
    pendingDraftsRef.current.set(draftKey, value);
    if (draftFlushTimerRef.current) return;
    draftFlushTimerRef.current = setTimeout(() => {
      draftFlushTimerRef.current = null;
      flushDrafts();
    }, 400);
  }, [flushDrafts]);
  useEffect(() => {
    const flush = () => flushDrafts();
    window.addEventListener("beforeunload", flush);
    return () => {
      window.removeEventListener("beforeunload", flush);
      flush();
    };
  }, [flushDrafts]);

  const setDraftForTab = useCallback((key: string, value: string) => {
    setDrafts((prev) => (prev[key] === value ? prev : { ...prev, [key]: value }));
    const tab = tabsRef.current.find((item) => item.key === key);
    if (tab) rememberDraft(tab.draftKey, value);
  }, [rememberDraft]);

  const openTab = useCallback((tab: ChatTab) => {
    // 同一个会话只允许存在一个标签页：并发 fork / 重复点击时，不再追加第二个
    // 同名 tab（旧行为会出现两个「你好」并导致 TabBar 布局抖动）。
    const sessionId = tab.session?.id;
    if (sessionId) {
      const existing = tabsRef.current.find((item) => item.session?.id === sessionId);
      if (existing) {
        activateTab(existing.key);
        return;
      }
    }
    // 同理：新标签必须先落到 tabs 里，否则 visibleKey 兜底会把视图卡在旧标签上。
    // commitTabs 已同步写 tabsRef.current，setTabs / setDrafts 都是紧急更新、同批次提交，
    // 与随后的 setActiveKey 在同一个 render 里生效 —— 不需要 flushSync
    // （在 effect 里调用它只会被 React 拒绝并报错）。
    commitTabs([...tabsRef.current, tab]);
    setDrafts((prev) => ({ ...prev, [tab.key]: readStoredDraft(tab.draftKey) }));
    activateTab(tab.key);
  }, [commitTabs, activateTab]);

  const closeTab = useCallback(
    (key: string) => {
      const prev = tabsRef.current;
      const index = prev.findIndex((tab) => tab.key === key);
      if (index < 0) return;
      const next = prev.filter((tab) => tab.key !== key);
      // 关标签 = 会话作用域结束：清掉它登记的定时器 / 观察者，防止泄漏。
      const closingSessionId = prev[index].session?.id;
      if (closingSessionId) sessionScope.disposeSession(closingSessionId);
      // 关掉的标签不再需要状态指示灯数据
      setTabActivity((activity) => {
        if (!activity[key]) return activity;
        const rest = { ...activity };
        delete rest[key];
        return rest;
      });

      if (next.length === 0) {
        // Closing the last tab lands on a fresh session tab, like a browser.
        const fresh = makeTab(null, cwd, t);
        commitTabs([fresh]);
        setDrafts((drafts) => ({ ...drafts, [fresh.key]: readStoredDraft(fresh.draftKey) }));
        activateTab(fresh.key);
        return;
      }

      commitTabs(next);
      if (activeKeyRef.current === key) {
        activateTab(next[Math.min(index, next.length - 1)].key);
      }
    },
    [commitTabs, activateTab, cwd],
  );

  // ------------------------------------------------------------------ files
  const handleOpenFile = useCallback(
    (filePath: string, fileName: string, line?: number) => {
      // 协作界面是监视器，不是编辑器：要从聊天里打开文件，先回单 Agent 视图，
      // 否则文件浮层被协作界面盖住，点了等于没反应。
      // 走同一个出口函数：它顺带把泳道收回单 Agent，否则回来照样写不了文件。
      if (collabSurfaceRef.current) handleCollaborationChange("single");
      // 文件优先：右栏收起时也要立刻展开，否则点了看不到任何东西。
      setRightPanelOpen(true);
      setOpenFile({ filePath, fileName, line });
    },
    [handleCollaborationChange],
  );

  const handleOpenDiff = useCallback((filePath: string, fileName: string) => {
    if (collabSurfaceRef.current) handleCollaborationChange("single");
    setRightPanelOpen(true);
    setOpenFile({ filePath, fileName, diff: true });
  }, [handleCollaborationChange]);

  // The status bar's Git button focuses the right panel's Git tab.
  const handleOpenGitDiff = useCallback(() => {
    setRightPanelOpen(true);
    setGitTabSignal((value) => value + 1);
  }, []);

  const handleCloseFile = useCallback(() => setOpenFile(null), []);

  /** Apply a Markdown code block to the file open in the right panel. */
  const handleApplyCode = useCallback((code: string, language?: string) => {
    if (!openFile || openFile.diff) return;
    setApplyRequest({ code, language, target: openFile });
  }, [openFile]);

  const handleInsertCode = useCallback((code: string, language?: string) => {
    const key = activeKeyRef.current;
    if (!key) return;
    const fenced = `\`\`\`${language ?? ""}
${code}
\`\`\``;
    setDrafts((prev) => {
      const current = prev[key] ?? "";
      const next = current.trim()
        ? `${current.replace(/\s+$/, "")}

${fenced}`
        : fenced;
      const tab = tabsRef.current.find((item) => item.key === key);
      if (tab) rememberDraft(tab.draftKey, next);
      return { ...prev, [key]: next };
    });
  }, [rememberDraft]);

  // 记住上一个项目，下次启动可以跳过等待会话列表直接出首屏。
  useEffect(() => {
    if (!cwd) return;
    try {
      window.localStorage.setItem(LAST_CWD_KEY, cwd);
    } catch {
      // 隐私模式 / 配额满：只是少一个加速项，不影响功能
    }
  }, [cwd]);

  const loadSessions = useCallback(async (force = false): Promise<SessionInfo[]> => {
    try {
      const sessions = await fetchSessions({ force });
      return [...sessions].sort(byModifiedDesc);
    } catch {
      return [];
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    // 首屏不等 /api/sessions（它要扫盘统计每个会话）：深链 cwd 或上次项目
    // 都能立刻开一个空白会话，列表随后到达只负责填充侧栏。
    const params = new URLSearchParams(window.location.search);
    const linkedCwd = parseCwdParam(params.get("cwd"));
    const eagerCwd =
      linkedCwd ??
      (params.get("session") ? null : parseCwdParam(window.localStorage.getItem(LAST_CWD_KEY)));
    if (eagerCwd && tabsRef.current.length === 0) {
      setCwd(eagerCwd);
      openTab(makeTab(null, eagerCwd, t));
    }
    const initialize = async (sorted: SessionInfo[]) => {
      // Strict-mode double mount / hot reload must not open duplicate tabs.
      if (tabsRef.current.length > 0) return;

      const view = resolveInitialView(window.location.search, sorted);
      if (view.kind === "project") {
        // Electron opens `/?cwd=<project>` for a new project window: start a
        // blank session in that folder, not the newest on-disk session.
        setCwd(view.cwd);
        openTab(makeTab(null, view.cwd, t));
        return;
      }
      if (view.kind === "session") {
        setCwd(view.session.cwd);
        openTab(makeTab(view.session, null, t));
        return;
      }
      // Nothing selected: the hero composer is a brand-new session in the
      // most recent project, so the first message can be sent immediately.
      setCwd((current) => current ?? view.cwd);
      if (view.cwd) {
        openTab(makeTab(null, view.cwd, t));
        return;
      }
      // No project at all: ask the server for a default so the first prompt
      // still has somewhere to run.
      let fallback: string | null = null;
      try {
        const res = await fetch("/api/default-cwd", { method: "POST" });
        if (res.ok) fallback = ((await res.json()) as { cwd?: string }).cwd ?? null;
      } catch {
        // Keep the empty-project hero; the server will reject the first send.
      }
      if (cancelled) return;
      if (fallback) setCwd(fallback);
      openTab(makeTab(null, fallback, t));
    };

    void loadSessions().then((sorted) => {
      if (cancelled) return;
      void initialize(sorted);
    });
    return () => {
      cancelled = true;
    };
  }, [loadSessions, openTab]);

  /**
   * Sidebar click: open the session in its own tab. Clicking an already-open
   * session just focuses that tab, and the current chat is never replaced.
   */
  const handleSelect = useCallback(
    (session: SessionInfo) => {
      const existing = tabsRef.current.find((tab) => tab.session?.id === session.id);
      if (existing) {
        activateTab(existing.key);
        if (session.cwd) setCwd(session.cwd);
        return;
      }
      // 不再包 startTransition：侧栏点击是用户最直接的输入，被流式更新打断时
      // 表现为「点了没反应」。开关标签的同步成本可控（pane 本来就要挂载）。
      openTab(makeTab(session, null, t));
      if (session.cwd) setCwd(session.cwd);
    },
    [activateTab, openTab],
  );

  const handleNewSession = useCallback(async (targetCwd?: string) => {
    let target = targetCwd ?? activeCwd;
    if (!target) {
      try {
        const res = await fetch("/api/default-cwd", { method: "POST" });
        if (res.ok) {
          const data = (await res.json()) as { cwd?: string };
          target = data.cwd ?? null;
        }
      } catch {
        // Without a project folder there is nothing to create a session in.
      }
    }
    // A brand-new session tab can live without a project; the server picks
    // the default cwd when the first message is sent.
    if (target) setCwd(target);
    openTab(makeTab(null, target ?? null, t));
  }, [activeCwd, openTab]);

  /**
   * Picks a local folder and opens it as its own project window. In Electron
   * this goes through the preload bridge (`electronAPI.selectDirectory` /
   * `electronAPI.openWindow`); the browser dev build falls back to the
   * server-side Windows picker plus a new tab.
   */
  /**
   * 「Loop」按钮：往当前会话投一条固定指令（边界 + 判据见 lib/loop-prompt）。
   * 新会话标签还没有 session，指令先落进输入框 —— 首条 prompt 的建会话流程
   * 在 ChatSurface 手里，这里不复制一份。
   */
  /* 实验开关：关着时按钮/轮询/停止一起收起（设置里 loopEnabled，默认关）。 */
  const loopEnabled = useLoopEnabled();
  const [loopBusy, setLoopBusy] = useState(false);
  const [loopError, setLoopError] = useState<string | null>(null);
  /* 跑没跑不读账本：搜索循环不调 iteration_finish，账本的 finishedAt 永远是 null，
     灯会一直停在「停止」。改成跟着本会话自己的一轮走（tabActivity.live），
     点过 Loop 的那个标签才认——普通一轮不该显示成 loop。 */
  const [loopKeys, setLoopKeys] = useState<Record<string, boolean>>({});
  /* 每个标签自己的发送函数（ChatSurface 挂载时登记，卸载时撤销）。 */
  const tabSendersRef = useRef(new Map<string, (text: string) => void>());
  const [loopOutcome, setLoopOutcome] = useState<string | null>(null);
  const [loopPending, setLoopPending] = useState(0);
  /* 点完按钮立刻读一次，不用等 15s 那一拍：否则用户看到的永远是上一拍的状态。 */
  const refreshLoopStatusRef = useRef<() => void>(() => undefined);
  useEffect(() => {
    if (!activeCwd || !loopEnabled) return;
    let alive = true;
    const load = async () => {
      try {
        const response = await fetch("/api/loop/status?cwd=" + encodeURIComponent(activeCwd));
        if (!response.ok) return;
        const data = (await response.json()) as {
          iteration?: { current?: { finishedAt?: number | null; outcome?: string | null } | null };
          pendingApprovals?: string[];
        };
        const current = data.iteration?.current ?? null;
        if (alive) {
          setLoopOutcome(current?.finishedAt != null ? (current.outcome ?? null) : null);
          setLoopPending(data.pendingApprovals?.length ?? 0);
        }
      } catch {
        // 读数失败不报警：下一轮轮询会自己恢复。
      }
    };
    refreshLoopStatusRef.current = () => void load();
    void load();
    const timer = setInterval(load, 15_000);
    return () => {
      alive = false;
      refreshLoopStatusRef.current = () => undefined;
      clearInterval(timer);
    };
  }, [activeCwd, loopEnabled]);
  const handleLoopStart = useCallback(async () => {
    const key = activeKey;
    if (!key) return;
    /* 没目标不开跑：LOOP_PROMPT 本身不带任务，发出去 agent 只能自己猜目标白烧 token。 */
    const goal = (drafts[key] ?? "").trim();
    if (!goal) {
      setLoopError(t("loop.needGoal"));
      return;
    }
    /* 走 ChatSurface 自己的发送路径（建会话 / 人物气泡 / 流状态 / 失败提示都在那里）。
       直连 /api/agent/<id> 会绕过它 —— 消息气泡不显示、运行态也不上报，
       表现就是「点了 Loop 像是什么都没发生」。 */
    const send = tabSendersRef.current.get(key);
    if (!send) {
      setLoopError(t("loop.notReady"));
      return;
    }
    setLoopBusy(true);
    setLoopError(null);
    try {
      const loopSessionId = tabs.find((item) => item.key === key)?.session?.id ?? null;
      const tier = effectiveLoopTier(goal, getLoopTierFor(loopSessionId));
      send(buildLoopPrompt(goal, tier));
      setDraftForTab(key, "");
      setLoopKeys((prev) => ({ ...prev, [key]: true }));
    } catch (error) {
      setLoopError(error instanceof Error ? error.message : String(error));
    } finally {
      setLoopBusy(false);
      refreshLoopStatusRef.current();
    }
  }, [activeKey, drafts, setDraftForTab, tabs, t]);

  /* 报错不常驻：几秒后自己收，不然标签栏一直挂着上次失败的提示。 */
  useEffect(() => {
    if (!loopError) return;
    const timer = setTimeout(() => setLoopError(null), 5000);
    return () => clearTimeout(timer);
  }, [loopError]);

  /** 「停止 Loop」= 中断本会话当前这一轮（loop 就是这一轮里的 agent 自己在转）。 */
  const handleLoopStop = useCallback(async () => {
    const active = tabs.find((tab) => tab.key === activeKey) ?? null;
    const sessionId = active?.session?.id ?? null;
    setLoopBusy(true);
    setLoopError(null);
    try {
      if (sessionId) await sendAgentCommand(sessionId, { type: "abort" });
      if (activeKey) setLoopKeys((prev) => ({ ...prev, [activeKey]: false }));
      /* 只 abort 会话不动账本：这一轮的 finishedAt 还是 null，按钮永远停在「停止 Loop」。 */
      if (activeCwd) {
        await fetch("/api/loop/abort", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ cwd: activeCwd }),
        });
      }
    } catch (error) {
      setLoopError(error instanceof Error ? error.message : String(error));
    } finally {
      setLoopBusy(false);
      refreshLoopStatusRef.current();
    }
  }, [tabs, activeKey, activeCwd]);

  const handleAddProject = useCallback(async () => {
    setProjectError(null);
    const api = getElectronApi();

    let dir: string | null = null;
    if (api) {
      try {
        dir = await api.selectDirectory();
      } catch {
        setProjectError(t("workbench.pickFolderFailed"));
        return;
      }
    } else {
      try {
        const res = await fetch("/api/select-directory", { method: "POST" });
        if (!res.ok) {
          setProjectError(t("workbench.pickFolderFailed"));
          return;
        }
        dir = ((await res.json()) as { path?: string | null }).path ?? null;
      } catch {
        setProjectError(t("workbench.pickFolderFailed"));
        return;
      }
    }
    if (!dir) return;

    // 两个「添加项目」入口（侧栏 +、Workbench 菜单）必须是同一件事：先让它出现在
    // 侧栏项目列表里，再决定要不要另开一个项目窗口。以前这里只开窗、不进列表，
    // 于是从 Workbench 加的项目在侧栏永远看不到。
    // 不 await：开窗是主操作，列表写入只是附带，Host 慢时不该让窗口迟迟不出来。
    void addSidebarProjectPath(dir);

    const path = buildProjectWindowPath(dir);
    if (api?.openWindow) {
      await api.openWindow(path);
      return;
    }
    window.open(path, "_blank", "noopener");
  }, [t]);

  /**
   * A prompt created a real session for a "新会话" tab: adopt its identity
   * without remounting the pane (streaming state stays intact).
   */
  const handleSessionCreated = useCallback(
    (key: string, created: SessionInfo) => {
      const tab = tabsRef.current.find((item) => item.key === key);
      if (!tab) return;
      const nextDraftKey = draftKeyFor(created, null);
      if (tab.draftKey !== nextDraftKey) {
        const stored = readStoredDraft(tab.draftKey);
        if (stored) rememberDraft(nextDraftKey, stored);
        rememberDraft(tab.draftKey, "");
      }
      commitTabs(
        tabsRef.current.map((item) =>
          item.key === key
            ? { ...item, session: created, newSessionCwd: null, title: tabTitle(created, t), draftKey: nextDraftKey }
            : item,
        ),
      );
      if (created.cwd) setCwd(created.cwd);
      setSessionsVersion((version) => version + 1);
      // The background auto-title finishes a few seconds into the first turn.
      // If its SSE event raced the sidebar's first refresh (or the stream was
      // reconnected), this one-shot refetch still picks the name up.
      // 会话作用域定时器：标签关掉就自动取消，别让孤儿回调继续拉列表。
      sessionScope.setTimeout(
        created.id,
        () => {
          // 侧栏只认 sessionsVersion：单纯 fetch 一次没人用，标题/时间就永远不更新。
          // 只 bump 一次（不传 showLoading），列表不会被卸载重挂，也不会抖两下。
          invalidateSessions();
          setSessionsVersion((version) => version + 1);
        },
        6_000,
      );
    },
    [commitTabs, rememberDraft],
  );

  /** 预留会话的实现：标签、项目 cwd、认领路径在这里都齐了。 */
  const reservedTabsRef = useRef<Map<string, { sessionId: string }>>(new Map());
  const reservingRef = useRef<string | null>(null);
  const adoptReservedRef = useRef(handleSessionCreated);
  adoptReservedRef.current = handleSessionCreated;
  ensureCollabSessionRef.current = () => {
    const key = activeKeyRef.current;
    if (!key) return;
    const tab = tabsRef.current.find((item) => item.key === key);
    // 已经有会话（或已经预留过）：黑板要的 id 现成，不必再建。
    if (!tab || tab.session || reservedTabsRef.current.has(key)) return;
    const target = tab.newSessionCwd ?? activeCwd;
    // 没有工作区就建不出会话：保持空态，单 Agent 照用；连点只发一次。
    if (!target || reservingRef.current === key) return;
    reservingRef.current = key;
    setReservingTabKey(key);
    setReserveFailure(null);
    void (async () => {
      try {
        const reserved = await reserveSession(target);
        reservedTabsRef.current.set(key, { sessionId: reserved.sessionId });
        // 走既有的「新会话建好了」通道认领：标签换身份但不重挂面板。
        adoptReservedRef.current(key, reservedSessionInfo(reserved));
      } catch (error) {
        /**
         * 失败要显示出来。以前这里静默吞掉，于是「host 版本旧了 / 路由没注册 /
         * cwd 不可用」全都长成那块「还没有打开会话」的空态，看起来就是功能坏了、
         * 连为什么都不知道。面板会把它连同重试按钮一起画出来。
         */
        setReserveFailure({
          key,
          message: error instanceof Error ? error.message : String(error),
        });
      } finally {
        if (reservingRef.current === key) reservingRef.current = null;
        setReservingTabKey((current) => (current === key ? null : current));
      }
    })();
  };
  releaseCollabSessionRef.current = (key: string) => {
    const entry = reservedTabsRef.current.get(key);
    if (!entry) return;
    reservedTabsRef.current.delete(key);
    // 只删真正空的：用户可能已经在这个会话里说过话了。
    void releaseReservedSession(entry.sessionId).catch(() => undefined);
  };
  releaseCollabLaneRef.current = () => {
    const key = activeKeyRef.current;
    if (!key) return;
    const sid =
      tabsRef.current.find((item) => item.key === key)?.session?.id ??
      reservedTabsRef.current.get(key)?.sessionId ??
      null;
    if (!sid) return;
    /**
     * allowDirty：脏改动就是这个协作会话自己留下的，不存在「两条泳道搅在一起」；
     * 而为了干净工作区把人锁在有写工具还是没有之间，代价更大。收回属于单向降级：
     * 它只是把写工具还回来，不会再造出第二条正在改文件的泳道。
     */
    void sendCollabLane(sid, "solo", { allowDirty: true }).catch(() => undefined);
  };

  /** Keep tab titles in sync with auto-title / rename events. */
  const handleSessionRenamed = useCallback(async () => {
    setSessionsVersion((version) => version + 1);
    invalidateSessions();
    const sorted = await loadSessions(true);
    const byId = new Map(sorted.map((item) => [item.id, item]));
    commitTabs(
      tabsRef.current.map((tab) => {
        const fresh = tab.session ? byId.get(tab.session.id) : null;
        return fresh ? { ...tab, title: tabTitle(fresh, t) } : tab;
      }),
    );
  }, [commitTabs, loadSessions]);

  /**
   * A fork / branch-clone writes a new `.jsonl` server-side; the sidebar may not
   * see it for a moment, so resolve it with retries and then open it as a tab.
   */
  const handleSessionForked = useCallback(
    async (newSessionId: string) => {
      const found = await resolveForkedSession(
        newSessionId,
        async () => {
          try {
            const res = await fetch("/api/sessions");
            if (!res.ok) return [];
            const data = (await res.json()) as { sessions?: SessionInfo[] };
            return data.sessions ?? [];
          } catch {
            return [];
          }
        },
        async (id) => {
          try {
            const res = await fetch(`/api/sessions/${encodeURIComponent(id)}`);
            if (!res.ok) return null;
            const data = (await res.json()) as { info?: SessionInfo | null };
            return data.info ?? null;
          } catch {
            return null;
          }
        },
      );
      const sorted = await loadSessions();
      setSessionsVersion((version) => version + 1);
      const target = found ?? sorted.find((item) => item.id === newSessionId) ?? null;
      if (!target) return;
      handleSelect(target);
    },
    [handleSelect, loadSessions],
  );

  /** A deleted session closes its tab(s); the chat area falls back to another. */
  const handleSessionDeleted = useCallback(
    (sessionId: string) => {
      const affected = tabsRef.current.filter((tab) => tab.session?.id === sessionId);
      if (affected.length > 0) {
        affected.forEach((tab) => closeTab(tab.key));
      }
      void loadSessions();
    },
    [closeTab, loadSessions],
  );

  /** 键盘/浮层按钮：收起浮层预览，只把文件树定位到该文件。 */
  const handleRevealFileInTree = useCallback((filePath: string) => {
    setRightPanelOpen(true);
    setOpenFile(null);
    setFileReveal((prev) => ({ path: filePath, nonce: (prev?.nonce ?? 0) + 1 }));
  }, []);

  /** File links in any transcript always land in the right panel — and the tree follows. */
  const handleOpenChatFile = useCallback(
    (filePath: string, fileName: string, line?: number) => {
      handleOpenFile(filePath, fileName, line);
      // 树里同步展开父目录并高亮：浮层会盖住树，收起浮层时位置已经在那儿了。
      setFileReveal((prev) => ({ path: filePath, nonce: (prev?.nonce ?? 0) + 1 }));
    },
    [handleOpenFile],
  );

  // Per-tab callbacks are cached by tab key so ChatPane's memo() holds: typing
  // in one tab only re-renders that tab.
  /**
   * 后台标签状态：live = 引擎实时状态；done = 后台跑完但用户还没切回去看。
   * 只在真正变化时才 setState，避免流式事件把 Workbench 也一起重渲染。
   */
  const [tabActivity, setTabActivity] = useState<
    Record<
      string,
      { live: "idle" | "running" | "waiting"; done: boolean; doneAt?: number; summary?: string }
    >
  >({});

  /** 侧栏刷新节流：一轮结束后最多补一次列表刷新，避免每个工具回合都扫盘。 */
  const sessionsRefreshTimerRef = useRef<number | null>(null);
  const scheduleSessionsRefresh = useCallback(() => {
    if (sessionsRefreshTimerRef.current !== null) return;
    sessionsRefreshTimerRef.current = window.setTimeout(() => {
      sessionsRefreshTimerRef.current = null;
      invalidateSessions();
      setSessionsVersion((version) => version + 1);
    }, 1_200);
  }, []);

  /** 镜像每个标签的实时活动，用来判断"忙 → 空闲"这一跳。 */
  const liveActivityRef = useRef<Record<string, "idle" | "running" | "waiting">>({});

  const reportTabActivity = useCallback(
    (key: string, activity: "idle" | "running" | "waiting", summary?: string) => {
      const previousLive = liveActivityRef.current[key];
      liveActivityRef.current[key] = activity;
      const busyNow = activity === "running" || activity === "waiting";
      // 忙 → 空闲 = 这一轮真的跑完了：侧栏的消息数/时间/自动标题都变了，补一次刷新。
      if (!busyNow && (previousLive === "running" || previousLive === "waiting")) {
        scheduleSessionsRefresh();
      }
      setTabActivity((previous) => {
        const current = previous[key];
        const busy = activity === "running" || activity === "waiting";
        // 从忙 → 空闲，且当时不是前台标签 → 记为「后台已完成未读」
        const finishedForeground = current && (current.live === "running" || current.live === "waiting");
        const done = busy
          ? false
          : finishedForeground
            ? activeKeyRef.current !== key
            : (current?.done ?? false);
        const doneAt = done ? (current?.doneAt ?? Date.now()) : undefined;
        const nextSummary = done ? summary : undefined;
        if (
          current &&
          current.live === activity &&
          current.done === done &&
          current.summary === nextSummary
        ) {
          return previous;
        }
        return { ...previous, [key]: { live: activity, done, doneAt, summary: nextSummary } };
      });
    },
    [scheduleSessionsRefresh],
  );

  /** 已读：清掉完成状态（切到该标签 / 点「已读」/ 卡片自动淡出后都走这里）。 */
  const markTabRead = useCallback((key: string) => {
    setTabActivity((previous) => {
      const current = previous[key];
      if (!current?.done) return previous;
      return { ...previous, [key]: { ...current, done: false, doneAt: undefined, summary: undefined } };
    });
  }, []);

  const paneActionsRef = useRef({
    setDraftForTab,
    handleSessionCreated,
    handleNewSession,
    reportActivity: reportTabActivity,
  });
  useEffect(() => {
    paneActionsRef.current = {
      setDraftForTab,
      handleSessionCreated,
      handleNewSession,
      reportActivity: reportTabActivity,
    };
  }, [setDraftForTab, handleSessionCreated, handleNewSession, reportTabActivity]);

  /**
   * Per-tab handler cache. Handlers must keep a STABLE identity for the whole
   * lifetime of a tab: `ChatPane` is memoized, and a new callback would force
   * every already-mounted pane to re-render its full transcript（打开/切换会话
   * 时的主要卡顿源）。So we build each tab's handlers once and only swap the
   * implementation they call through `paneActionsRef`.
   */
  const paneHandlersCache = useRef(new Map<string, PaneHandlers>());
  const paneHandlers = useMemo(() => {
    const map = new Map<string, PaneHandlers>();
    const cache = paneHandlersCache.current;
    for (const tab of tabs) {
      let handlers = cache.get(tab.key);
      if (!handlers) {
        const key = tab.key;
        handlers = {
          onDraftChange: (value) => paneActionsRef.current.setDraftForTab(key, value),
          onRegisterSend: (send) => {
            if (send) tabSendersRef.current.set(key, send);
            else tabSendersRef.current.delete(key);
          },
          onSessionCreated: (session) => paneActionsRef.current.handleSessionCreated(key, session),
          onNewSession: () => {
            const current = tabsRef.current.find((item) => item.key === key);
            const targetCwd = current?.session?.cwd ?? current?.newSessionCwd ?? undefined;
            void paneActionsRef.current.handleNewSession(targetCwd);
          },
          onActivityChange: (activity, summary) =>
            paneActionsRef.current.reportActivity(key, activity, summary),
        };
        cache.set(key, handlers);
      }
      map.set(tab.key, handlers);
    }
    // 关闭的标签别再占缓存
    for (const key of cache.keys()) {
      if (!map.has(key)) cache.delete(key);
    }
    return map;
  }, [tabs]);

  /** 标签页里打开的会话 id：传给左栏，用来标出"哪些会话是打开的"。 */
  const openSessionIds = useMemo(() => {
    const ids = new Set<string>();
    for (const tab of tabs) if (tab.session?.id) ids.add(tab.session.id);
    return ids;
  }, [tabs]);

  // 后台完成的任务：提示条的数据源（顺序沿用标签顺序，时间用于排序/自动淡出）
  /**
   * 子 Agent 完成卡片：与对话标签的完成卡片共用同一个栈（最多 3 张）。
   * key = `agent:<kind>:<id>`，目标任务存在 ref 里（卡片只需要展示，不需要 sessionId）。
   */
  const [agentDone, setAgentDone] = useState<DoneTaskItem[]>([]);
  const agentDoneTargets = useRef(new Map<string, string>());

  const handleAgentDone = useCallback((event: AgentRailDoneEvent) => {
    const key = `agent:${event.id}`;
    agentDoneTargets.current.set(key, event.parentSessionId);
    const entry = getSessionTitleEntry(event.parentSessionId);
    const project = projectNameOf(event.cwd || entry?.cwd);
    const sessionLabel = entry?.title?.trim() || t("workbench.session");
    const title = `${project} › ${sessionLabel} · ${event.name}`;
    const summary = event.unverified
      ? t("workbench.doneUnverified")
      : event.status === "failed" || event.status === "crashed"
        ? t("workbench.failedHint")
        : t("workbench.doneHint");
    setAgentDone((current) => {
      const rest = current.filter((item) => item.key !== key);
      return [...rest, { key, title, doneAt: Date.now(), summary }].slice(-6);
    });
  }, []);

  /** 按 sessionId 打开（已在标签里就直接激活，否则按 id 取一次元数据再开）。 */
  const openSessionById = useCallback(
    (sessionId: string) => {
      const existing = tabsRef.current.find((tab) => tab.session?.id === sessionId);
      if (existing) {
        activateTab(existing.key);
        return;
      }
      void (async () => {
        try {
          const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}`);
          if (!res.ok) return;
          const data = (await res.json()) as { info?: SessionInfo | null };
          if (data.info) handleSelect(data.info);
        } catch {
          /* 打不开就算了：不弹错误，别打断当前对话 */
        }
      })();
    },
    [activateTab, handleSelect],
  );

  /** 点完成卡片：agent 卡片切到派生会话，普通卡片切标签。 */
  const handleDoneOpen = useCallback(
    (key: string) => {
      const sessionId = agentDoneTargets.current.get(key);
      if (!sessionId) {
        activateTab(key);
        return;
      }
      agentDoneTargets.current.delete(key);
      setAgentDone((current) => current.filter((item) => item.key !== key));
      openSessionById(sessionId);
    },
    [activateTab, openSessionById],
  );

  const handleDoneRead = useCallback(
    (key: string) => {
      if (agentDoneTargets.current.has(key)) {
        agentDoneTargets.current.delete(key);
        setAgentDone((current) => current.filter((item) => item.key !== key));
        return;
      }
      markTabRead(key);
    },
    [markTabRead],
  );

  const doneTasks = useMemo<DoneTaskItem[]>(() => {
    const list: DoneTaskItem[] = [...agentDone];
    for (const tab of tabs) {
      const activity = tabActivity[tab.key];
      if (!activity?.done) continue;
      list.push({
        key: tab.key,
        title: tab.title,
        doneAt: activity.doneAt ?? 0,
        summary: activity.summary,
      });
    }
    return list;
  }, [tabs, tabActivity, agentDone]);

  /**
   * 侧栏 / 右栏的回调全部提到组件级并 useCallback 固定身份：
   * 内联箭头函数会让上面两个 memo() 完全失效（每帧都是新 props）。
   */
  const handleSidebarNewSession = useCallback((_sessionId: string, targetCwd: string) => {
    void handleNewSession(targetCwd);
  }, [handleNewSession]);
  const handleSidebarExportSession = useCallback((session: SessionInfo) => {
    setExportSessionId(session.id);
  }, []);
  const handleSidebarCwdChange = useCallback((nextCwd: string | null) => {
    setCwd(nextCwd);
    // A not-yet-created tab follows the project the user picked.
    const key = activeKeyRef.current;
    if (!key) return;
    commitTabs(
      tabsRef.current.map((tab) =>
        tab.key === key && !tab.session
          ? { ...tab, newSessionCwd: nextCwd, draftKey: draftKeyFor(null, nextCwd) }
          : tab,
      ),
    );
  }, [commitTabs]);
  const handleSidebarCollapse = useCallback(() => setLeftSidebarOpen(false), []);
  const handleSidebarOpenProjectWindow = useCallback(() => {
    void handleAddProject();
  }, [handleAddProject]);
  const handleSidebarAtMention = useCallback((relativePath: string) => {
    const key = activeKeyRef.current;
    if (!key) return;
    const current = draftsRef.current[key] ?? "";
    setDraftForTab(key, `${current}${current && !current.endsWith(" ") ? " " : ""}@${relativePath} `);
  }, [setDraftForTab]);
  const handleRightPanelCollapse = useCallback(() => setRightPanelOpen(false), []);

  // 唯一的活动视图：activeKey 失效时退回到第一个标签
  const visibleKey = useMemo(() => {
    if (activeKey && tabs.some((tab) => tab.key === activeKey)) return activeKey;
    return tabs[0]?.key ?? null;
  }, [activeKey, tabs]);

  const compact = viewportWidth <= COMPACT_BREAKPOINT;
  /** 浮层里的右栏宽度：至少 COMPACT_PANEL_MIN_WIDTH，但不超过视口。 */
  const compactRightPanelWidth = Math.min(
    Math.max(rightPanelWidth, COMPACT_PANEL_MIN_WIDTH),
    Math.max(viewportWidth, 1),
  );

  return (
    <div className="app-shell-height flex w-full flex-col overflow-hidden bg-white">
      <TitleBar />

      <div className="relative flex min-h-0 flex-1">
        <div
          className={
            compact
              ? `absolute inset-y-0 left-0 z-30 flex h-full w-[260px] flex-col bg-white shadow-[0_0_24px_rgba(15,23,42,0.18)] transition-transform duration-200 ease-out ${
                  leftSidebarOpen ? "translate-x-0" : "pointer-events-none -translate-x-full"
                }`
              : `shrink-0 overflow-hidden transition-[width] duration-300 ${
                  leftSidebarOpen ? "w-[260px]" : "w-0"
                }`
          }
          aria-hidden={!leftSidebarOpen}
        >
          <div className="flex h-full w-[260px] flex-col overflow-hidden border-r border-black/[0.06] bg-white">
          <div className="flex min-h-0 flex-1 flex-col">
          <SidebarPane
            selectedSessionId={activeTab?.session?.id ?? null}
            onSelectSession={handleSelect}
            onNewSession={handleSidebarNewSession}
            refreshKey={sessionsVersion}
            openSessionIds={openSessionIds}
            onSessionDeleted={handleSessionDeleted}
            onExportSession={handleSidebarExportSession}
            selectedCwd={activeCwd}
            onCwdChange={handleSidebarCwdChange}
            onOpenFile={handleOpenFile}
            onCollapse={handleSidebarCollapse}
            onOpenProjectWindow={handleSidebarOpenProjectWindow}
            onAtMention={handleSidebarAtMention}
          />
          </div>
          <div ref={settingsMenuRef} className="relative shrink-0 px-2 pb-2 pt-2">
            {projectError && (
              <p role="status" className="px-1 pb-1 text-[11px] text-[#c2554e]">
                {projectError}
              </p>
            )}
            {/* 底部工具行：左（面板）右（元）两组，中间一条分隔。
                四个图标等分时读不出结构，也分不清哪些是面板、哪些是设置。 */}
            <div className="flex items-center justify-between gap-1">
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    openPanelTab("plugins");
                  }}
                  title={t("workbench.plugins")}
                  aria-label={t("workbench.plugins")}
                  className="sidebar-footer-action"
                >
                  <Puzzle size={16} strokeWidth={1.75} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    openPanelTab("agents");
                  }}
                  title={t("workbench.agents")}
                  aria-label={t("workbench.agents")}
                  className="sidebar-footer-action"
                >
                  {/* 保留机器人头像：和「Agent 协作」这个叫法一起看语义是对的，
                      换成两个小人反而像「成员列表」。 */}
                  <Bot size={16} strokeWidth={1.75} aria-hidden="true" />
                </button>
              </div>
              <div className="sidebar-footer-divider" aria-hidden="true" />
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => setUsageOpen(true)}
                  title={t("usage.title")}
                  aria-label={t("usage.title")}
                  aria-haspopup="dialog"
                  className="sidebar-footer-action"
                >
                  <svg
                    width="16"
                    height="16"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.75"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <line x1="18" y1="20" x2="18" y2="10" />
                    <line x1="12" y1="20" x2="12" y2="4" />
                    <line x1="6" y1="20" x2="6" y2="14" />
                  </svg>
                </button>
                <button
                  type="button"
                  onClick={() => setMenuOpen((open) => !open)}
                  title={t("workbench.settings")}
                  aria-label={t("workbench.settings")}
                  aria-haspopup="menu"
                  aria-expanded={menuOpen}
                  className="sidebar-footer-action"
                >
                  <Settings size={16} strokeWidth={1.75} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  onClick={() => setHelpOpen(true)}
                  title={t("workbench.helpTitle")}
                  aria-label={t("workbench.help")}
                  aria-haspopup="dialog"
                  className="sidebar-footer-action"
                >
                  <CircleHelp size={16} strokeWidth={1.75} aria-hidden="true" />
                </button>
              </div>
            </div>
            {menuOpen && (
              <div className="material-popover absolute bottom-full left-2 right-2 z-[60] mb-1 max-h-[min(72vh,600px)] overflow-y-auto rounded-xl p-1.5">
                {/* 三组 + 组名：11 项平铺时读不出结构。条目只放名字，
                    说明退到 title —— 「概念 + 冒号 + 三个并列项」的句式是 AI 味的最大来源。 */}
                {[
                  {
                    title: t("settings.menu.groupModels"),
                    items: [
                      { label: t("settings.menu.modelsLabel"), hint: t("settings.menu.modelsHint"), run: () => setSettingsModal("models") },
                      { label: t("settings.menu.autoLabel"), hint: t("settings.menu.autoHint"), run: () => setSettingsModal("auto") },
                      { label: t("settings.menu.auxLabel"), hint: t("settings.menu.auxHint"), run: () => setSettingsModal("aux") },
                      { label: t("settings.menu.sceneLabel"), hint: t("settings.menu.sceneHint"), run: () => setSettingsModal("scene") },
                      { label: t("settings.menu.providerLabel"), hint: t("settings.menu.providerHint"), run: () => setSettingsModal("providers") },
                    ],
                  },
                  {
                    title: t("settings.menu.groupExtensions"),
                    items: [
                      { label: t("settings.menu.pluginsLabel"), hint: t("settings.menu.pluginsHint"), run: () => setSettingsModal("plugins") },
                      { label: t("settings.menu.extensionsLabel"), hint: t("settings.menu.extensionsHint"), run: () => setSettingsModal("extensions") },
                      { label: t("settings.menu.mcpLabel"), hint: t("settings.menu.mcpHint"), run: () => setSettingsModal("mcp") },
                      { label: t("settings.menu.skillsLabel"), hint: t("settings.menu.skillsHint"), run: () => setSettingsModal("skills") },
                    ],
                  },
                  {
                    title: t("settings.menu.groupApp"),
                    items: [
                      { label: t("settings.menu.appearanceLabel"), hint: t("settings.menu.appearanceHint"), run: () => setSettingsModal("appearance") },
                      { label: t("settings.menu.generalLabel"), hint: t("settings.menu.generalHint"), run: () => setSettingsModal("general") },
                      { label: t("settings.menu.devLabel"), hint: t("settings.menu.devHint"), run: () => setSettingsModal("dev") },
                      { label: t("settings.menu.aboutLabel"), hint: t("settings.menu.aboutHint"), run: () => setSettingsModal("about") },
                    ],
                  },
                ].map((group, groupIndex) => (
                  <div key={group.title}>
                    {groupIndex > 0 && <div className="settings-menu-sep" aria-hidden="true" />}
                    <div className="settings-menu-group-title">{group.title}</div>
                    {group.items.map((item) => (
                      <button
                        key={item.label}
                        type="button"
                        title={item.hint}
                        onClick={() => {
                          setMenuOpen(false);
                          item.run();
                        }}
                        className="settings-menu-item"
                      >
                        {item.label}
                      </button>
                    ))}
                  </div>
                ))}
              </div>
            )}
          </div>
          </div>
        </div>

        <div className="relative flex min-w-0 flex-1 flex-col">
          <SessionTabBar
            tabs={tabs.map((tab) => {
              const activity = tabActivity[tab.key];
              const status: SessionTabStatus =
                activity?.live === "waiting"
                  ? "waiting"
                  : activity?.live === "running"
                    ? "running"
                    : activity?.done
                      ? "done"
                      : "none";
              return {
                key: tab.key,
                title: tab.title,
                sessionId: tab.session?.id ?? null,
                cwd: tab.session?.cwd ?? tab.newSessionCwd,
                status,
              };
            })}
            activeKey={activeKey}
            onSelect={activateTab}
            onReorder={reorderTabs}
            onClose={(key) => {
              forgetTabCollaboration(key);
              /* 协作面板的现场记忆（草稿 / 抽屉 / 筛选）跟着标签一起清：不清就会随开关标签涨。 */
              forgetCollabUi(key);
              // 关掉一个没说过话的占位会话：否则侧栏会攒下一堆空对话。
              releaseCollabSessionRef.current(key);
              closeTab(key);
            }}
            onNew={() => {
              void handleNewSession();
            }}
            leftCollapsed={!leftSidebarOpen}
            onExpandLeft={() => setLeftSidebarOpen(true)}
            /* 协作模式下右栏不存在（宽度被 !collabSurface 压成 0）：这时渲染「展开右栏」
               按钮等于给一个点了没反应的死控件 —— 按钮要展开的东西此刻不在。 */
            rightCollapsed={!rightPanelOpen && !collabSurface}
            onExpandRight={() => setRightPanelOpen(true)}
            /* 协作模式下右栏不存在，别给一个点了没反应的收起按钮。 */
            onCollapseRight={collabSurface ? undefined : handleRightPanelCollapse}
            collaboration={collabMode}
            onCollaborationChange={handleCollaborationChange}
          />

          <div className="relative flex min-h-0 min-w-0 flex-1">
            {/* Every open tab stays mounted: streaming, scroll position and
                draft survive switching. Inactive panes are just hidden.
                `visibleKey` 兜底：activeKey 指向已关闭/未知标签时，至少显示第一个，
                绝不让「一个都不显示」或「两个都显示」的情况出现。 */}
            {tabs.map((tab) => {
              const handlers = paneHandlers.get(tab.key);
              const visible = tab.key === visibleKey;
              if (!handlers) return null;
              return (
                <div
                  key={tab.key}
                  aria-hidden={!visible}
                  /* 协作模式把主聊天收起但不卸载：draft、流、滚动位置都要留着。
                     切回单 Agent 立刻回来。 */
                  className={visible && !collabSurface ? "flex min-h-0 min-w-0 flex-1" : "hidden"}
                >
                  <ChatPane
                    session={tab.session}
                    newSessionCwd={tab.newSessionCwd}
                    draft={drafts[tab.key] ?? ""}
                    active={tab.key === activeKey}
                    modelsRefreshKey={modelsVersion}
                    onDraftChange={handlers.onDraftChange}
                    onRegisterSend={handlers.onRegisterSend}
                    onSessionCreated={handlers.onSessionCreated}
                    onSessionRenamed={handleSessionRenamed}
                    onNewSession={handlers.onNewSession}
                    onActivityChange={handlers.onActivityChange}
                    onInsertCode={handleInsertCode}
                    applyTargetName={openFile && !openFile.diff ? openFile.fileName : null}
                    rightPanelOpen={rightPanelOpen}
                    onApplyCode={handleApplyCode}
                    onOpenGitDiff={handleOpenGitDiff}
                    onOpenFile={handleOpenChatFile}
                    onSessionForked={handleSessionForked}
                    onStartLoop={
                      loopEnabled
                        ? () => {
                            /* 这一轮还在跑（含 queue 排队场景）：再发只会又进队列，之前点 4 次排了 4 条。 */
                            const live = activeKey ? tabActivity[activeKey]?.live : undefined;
                            if (live === "running" || live === "waiting") {
                              setLoopError(t("loop.runningHint"));
                              return;
                            }
                            void handleLoopStart();
                          }
                        : undefined
                    }
                    onStopLoop={loopEnabled ? () => void handleLoopStop() : undefined}
                    /* 开关关掉时 button 根本不会渲染（另两个 handler 是 undefined），这里保持字面回调。 */
                    onOpenLoopPending={() => handleCollaborationChange("collab")}
                    loopRunning={
                      !!activeKey &&
                      !!loopKeys[activeKey] &&
                      (tabActivity[activeKey]?.live === "running" || tabActivity[activeKey]?.live === "waiting")
                    }
                    loopBusy={loopBusy}
                    loopError={loopError}
                    loopOutcome={loopOutcome}
                    loopPending={loopPending}
                    /* 协作模式：中间栏与右侧任务流展示同一批内容，这一栏只承担结论。 */
                    condenseTurns={collabSurface}
                  />
                </div>
              );
            })}

            {/* 协作模式：中间这一栏直接切成「聊天 | 任务流」，不是往右栏塞一块面板。
                文件面板让位（宽度归 0），点聊天里的文件会自动切回单 Agent。 */}
            {collabSurface && (
              <div className="flex min-h-0 min-w-0 flex-1">
                <CollabSurface
                  sessionId={activeTab?.session?.id ?? null}
                  /* 现场记忆按标签存：新标签在首条消息前没有 session id，
                     用 sessionId 当键会让草稿/抽屉/进度在切换标签后全部还原。 */
                  memoryKey={activeKey}
                  cwd={activeCwd}
                  reserving={reservingTabKey !== null && reservingTabKey === activeKey}
                  reserveError={
                    reserveFailure && reserveFailure.key === activeKey
                      ? reserveFailure.message
                      : null
                  }
                  onRetryReserve={() => ensureCollabSessionRef.current()}
                  onOpenSession={openSessionById}
                  onExit={() => handleCollaborationChange("single")}
                />
              </div>
            )}
          </div>
        </div>

        {compact && (leftSidebarOpen || rightPanelOpen) && (
          <div
            role="presentation"
            onClick={() => {
              setLeftSidebarOpen(false);
              setRightPanelOpen(false);
            }}
            className="absolute inset-0 z-20 bg-slate-900/10"
            aria-hidden="true"
          />
        )}

        <div
          className={
            compact
              ? `absolute inset-y-0 right-0 z-30 h-full bg-white shadow-[0_0_24px_rgba(15,23,42,0.18)] transition-transform duration-200 ease-out ${
                  rightPanelOpen ? "translate-x-0" : "pointer-events-none translate-x-full"
                }`
              : `relative shrink-0 overflow-hidden ${
                  rightPanelResizing
                    ? ""
                    : "transition-[width] duration-200 ease-in-out"
                } ${rightPanelOpen ? "" : "pointer-events-none"}`
          }
          style={{
            width: compact
              ? compactRightPanelWidth
              : rightPanelOpen && !collabSurface
                ? rightPanelWidth
                : 0,
          }}
          /* 协作模式下宽度归 0，但面板并没有卸载：不加 inert 的话里面那排按钮
             仍然能被 Tab 聚焦，焦点会跑到看不见的地方。 */
          aria-hidden={!rightPanelOpen || collabSurface}
          inert={!rightPanelOpen || collabSurface}
        >
          {rightPanelOpen && !compact && !collabSurface && (
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label={t("workbench.resizePanel")}
              title={t("workbench.resizePanelHint")}
              onPointerDown={startRightPanelResize}
              onPointerMove={moveRightPanelResize}
              onPointerUp={endRightPanelResize}
              onPointerCancel={endRightPanelResize}
              className="absolute inset-y-0 left-0 z-30 w-1 touch-none cursor-col-resize bg-transparent transition-colors hover:bg-[#D9E5FB] active:bg-accent/30"
              style={{ touchAction: "none" }}
            />
          )}
          {/* 内部固定宽度：折叠/展开只裁剪外层，内容不逐帧重排 → 过渡流畅。 */}
          <div
            className="h-full"
            style={{ width: compact ? compactRightPanelWidth : rightPanelWidth }}
          >
            <RightPanelPane
              cwd={activeCwd}
              sessionId={activeTab?.session?.id ?? null}
              explorerRefreshKey={explorerRefreshKey}
              viewerRefreshKey={fileViewerRefreshKey}
              openFile={openFile}
              gitOpenSignal={gitTabSignal}
              fileReveal={fileReveal}
              onRevealInTree={handleRevealFileInTree}
              onOpenFile={handleOpenFile}
              onOpenDiff={handleOpenDiff}
              onCloseFile={handleCloseFile}
              onCollapse={handleRightPanelCollapse}
              onOpenSession={openSessionById}
              onAgentDone={handleAgentDone}
              browserCovered={Boolean(
                applyRequest || settingsModal || helpOpen || usageOpen || exportSessionId !== null
              )}
            />
          </div>
        </div>
      </div>

      <NotificationCenter doneItems={doneTasks} onOpenDone={handleDoneOpen} onReadDone={handleDoneRead} />

      {applyRequest && (
        <ApplyCodeModal
          target={applyRequest.target}
          code={applyRequest.code}
          language={applyRequest.language}
          cwd={activeCwd}
          onClose={() => setApplyRequest(null)}
          onApplied={() => {
            setExplorerRefreshKey((key) => key + 1);
            setFileViewerRefreshKey((key) => key + 1);
          }}
        />
      )}
      {settingsModal && (
        <SettingsCenter
          tab={settingsModal}
          onTabChange={(next) => setSettingsModal(next)}
          onClose={() => setSettingsModal(null)}
          sessionId={activeTab?.session?.id ?? null}
          cwd={activeCwd ?? cwd ?? null}
          onModelsChanged={() => setModelsVersion((version) => version + 1)}
        />
      )}
      <HelpModal open={helpOpen} onClose={() => setHelpOpen(false)} />
      <UsageDashboard open={usageOpen} onClose={() => setUsageOpen(false)} />

      <SessionExportModal
        isOpen={exportSessionId !== null}
        onClose={() => setExportSessionId(null)}
        sessionId={exportSessionId}
      />
      <ReleaseNotesCard />
    </div>
  );
}

export default Workbench;
