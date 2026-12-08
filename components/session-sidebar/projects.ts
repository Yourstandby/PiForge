import { normalizeProjectPath } from "../../lib/project-color.ts";
import type { SessionInfo } from "../../lib/types";
import { buildSessionTree, type SessionTreeNode } from "./helpers.ts";

export interface SidebarProject {
  key: string;
  cwd: string;
  name: string;
  parentPath: string;
  sessions: SessionInfo[];
  tree: SessionTreeNode[];
  modified: string;
}

// Only Windows paths are case-insensitive. Keep the original cwd for all actions.
export function projectKey(cwd: string): string {
  // 归一化只有一处实现（lib/project-color.ts），项目色块才能与分组结果严格一致。
  return normalizeProjectPath(cwd);
}

export function projectName(cwd: string): string {
  const path = cwd.replace(/[\\/]+$/, "");
  return path.split(/[\\/]/).pop() || cwd;
}

/**
 * 子 agent 的工作树不是「用户项目」。
 *
 * 判定用路径片段而不是 `os.homedir()`：这个文件跑在渲染进程，不引入 node 模块。
 * 工作树根由 agent-host/orchestrator.ts 的 defaultWorktreeRoot() 固定为
 * `~/.pi/orchestrator-worktrees`，所以片段匹配足够稳。
 */
const AGENT_WORKTREE_PATH = /[\\/]\.pi[\\/]orchestrator-worktrees[\\/]/i;

export function isAgentWorktreeCwd(cwd: string): boolean {
  return AGENT_WORKTREE_PATH.test(cwd);
}

/**
 * 项目根：cwd 里第一个「工具私有目录」（以 `.` 开头的路径段）之后的一切都属于
 * 程序自己的存储，不该在侧栏各占一行。
 *
 * 起因：open_design 每建一个设计工程就在 `<repo>/.od-projects/<uuid>` 下开会话，
 * 侧栏于是把每个 UUID 都当成一个项目；用户「从侧栏移除」后，下一个工程换了新
 * UUID，又冒出一行——看起来像移除失效，实际是另一个 key。
 *
 * 边界刻意选窄：只用点目录当信号（`.od-projects` / `.pi` / `.git` / `.cache`），
 * 不做「归到最近的已知项目」那种推断 —— 那会把 `D:/Foo/packages/app` 并进
 * `D:/Foo`，用户就没法把两个工程分开看了。点目录段恰好是最后一段时不截断，
 * 用户真的直接在某 `.xxx` 目录里工作时保留它自己的身份。
 */
export function projectRootOf(cwd: string): string {
  const raw = (cwd ?? "").trim();
  if (!raw) return raw;
  const normalized = raw.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!normalized) return raw;
  const segments = normalized.split("/");
  const cut = segments.findIndex((segment, index) => index > 0 && index < segments.length - 1 && /^\.[^.]/.test(segment));
  if (cut <= 0) return raw;
  return segments.slice(0, cut).join("/") || raw;
}

export function sessionTitle(session: SessionInfo): string {
  return session.name || session.firstMessage || session.id.slice(0, 12);
}

export function groupProjects(sessions: SessionInfo[], paths: string[] = []): SidebarProject[] {
  const byPath = new Map<string, SidebarProject>();
  const ensureProject = (rawCwd: string): SidebarProject | undefined => {
    // 先摘掉子 agent 的工作树：它们的父目录是用户家目录，若先归并会把整片
    // `~/.pi/orchestrator-worktrees/*` 塞进 `~` 这个项目里。
    if (isAgentWorktreeCwd(rawCwd)) return undefined;
    const cwd = projectRootOf(rawCwd);
    const key = projectKey(cwd);
    let project = byPath.get(key);
    if (!project) {
      project = {
        key, cwd, name: projectName(cwd),
        parentPath: cwd.replace(/[\\/]+$/, "").replace(/[\\/][^\\/]*$/, ""),
        sessions: [], tree: [], modified: "",
      };
      byPath.set(key, project);
    }
    return project;
  };
  for (const session of sessions) {
    const project = ensureProject(session.cwd);
    if (!project) continue;
    project.sessions.push(session);
    if (session.modified > project.modified) project.modified = session.modified;
  }
  for (const cwd of paths) {
    if (cwd.trim()) ensureProject(cwd);
  }
  for (const project of byPath.values()) project.tree = buildSessionTree(project.sessions);
  return [...byPath.values()].sort((a, b) => b.modified.localeCompare(a.modified) || a.name.localeCompare(b.name));
}

function filterTree(nodes: SessionTreeNode[], matches: (session: SessionInfo) => boolean): SessionTreeNode[] {
  return nodes.flatMap((node) => {
    if (matches(node.session)) return [node];
    const children = filterTree(node.children, matches);
    return children.length ? [{ ...node, children }] : [];
  });
}

export function searchProjects(projects: SidebarProject[], query: string): SidebarProject[] {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return projects;
  return projects.flatMap((project) => {
    const projectText = `${project.name} ${project.cwd}`.toLocaleLowerCase();
    if (terms.every((term) => projectText.includes(term))) return [project];
    const tree = filterTree(project.tree, (session) => {
      const text = `${projectText} ${sessionTitle(session)} ${session.firstMessage} ${session.id}`.toLocaleLowerCase();
      return terms.every((term) => text.includes(term));
    });
    return tree.length ? [{ ...project, tree }] : [];
  });
}

export interface SidebarPreferences {
  paths: string[];
  expanded: Record<string, boolean>;
  explorerOpen: boolean;
  sortMode: ProjectSortMode;
  projectOrder: string[];
  /** 最近活跃的几个项目自动展开，其余收进「其他项目」收纳盒。缺省开启。 */
  autoCollapse: boolean;
  /** 「其他项目」收纳盒是否展开。 */
  projectAsideOpen: boolean;
  /** 用户给项目起的显示名（key → 名称），只改左栏显示，不动目录。 */
  projectNames: Record<string, string>;
  /** 用户从侧栏移除的项目 key：只是不显示，会话与目录都还在，重新添加同一目录即可恢复。 */
  hiddenProjects: string[];
}

/** 自动展开的最近项目数量。 */
export const AUTO_EXPAND_RECENT = 3;

export type ProjectSortMode = "name" | "recent" | "manual";

export const defaultSidebarPreferences: SidebarPreferences = {
  paths: [], expanded: {}, explorerOpen: true, sortMode: "name", projectOrder: [],
  autoCollapse: true, projectAsideOpen: false,
  projectNames: {}, hiddenProjects: [],
};

/** 最近活跃的项目 key（按 modified 降序取前 N 个）。 */
export function recentProjectKeys(projects: SidebarProject[], limit = AUTO_EXPAND_RECENT): Set<string> {
  return new Set([...projects]
    .sort((a, b) => b.modified.localeCompare(a.modified))
    .slice(0, Math.max(0, limit))
    .map((project) => project.key));
}

/**
 * 某个项目当前是否展开。
 * 优先级：搜索（全展开）> 用户手动展开/收起 > 当前项目 / 最近 N 个。
 * 手动的记录在 preferences.expanded 里，一旦写过就以它为谁，避免刷新后被自动策略改回去。
 */
export function projectExpanded(key: string, options: {
  expanded: Record<string, boolean>;
  activeKey: string | null;
  recentKeys: ReadonlySet<string>;
  searching: boolean;
  autoCollapse: boolean;
}): boolean {
  if (options.searching) return true;
  const manual = options.expanded[key];
  if (typeof manual === "boolean") return manual;
  if (!options.autoCollapse) return key === options.activeKey;
  return key === options.activeKey || options.recentKeys.has(key);
}

/**
 * 把项目列表拆成「常规区」和「收纳盒」。
 * 只有最近 N 个、当前项目、用户手动展开过的留在常规区；其余进收纳盒。
 * 关闭 autoCollapse 时原样返回（等价于旧行为）。
 */
export function partitionProjects(projects: SidebarProject[], options: {
  recentKeys: ReadonlySet<string>;
  activeKey: string | null;
  expanded: Record<string, boolean>;
  autoCollapse: boolean;
}): { main: SidebarProject[]; aside: SidebarProject[] } {
  if (!options.autoCollapse) return { main: projects, aside: [] };
  const main: SidebarProject[] = [];
  const aside: SidebarProject[] = [];
  for (const project of projects) {
    const pinned = options.expanded[project.key] === true
      || project.key === options.activeKey
      || options.recentKeys.has(project.key);
    (pinned ? main : aside).push(project);
  }
  return { main, aside };
}

export function sortProjects(projects: SidebarProject[], mode: ProjectSortMode, order: string[] = [], locale = "en"): SidebarProject[] {
  const collator = new Intl.Collator(locale, { numeric: true, sensitivity: "base" });
  const byName = (a: SidebarProject, b: SidebarProject) =>
    collator.compare(a.name, b.name) || a.key.localeCompare(b.key);
  const positions = new Map(order.map((key, index) => [key, index]));
  return [...projects].sort((a, b) => {
    if (mode === "recent") return b.modified.localeCompare(a.modified) || byName(a, b);
    if (mode === "manual") {
      const delta = (positions.get(a.key) ?? Infinity) - (positions.get(b.key) ?? Infinity);
      if (delta && !Number.isNaN(delta)) return delta;
    }
    return byName(a, b);
  });
}

/**
 * 应用用户对项目的显示偏好：先按 hiddenProjects 摘掉「从侧栏移除」的项目，
 * 再套用 projectNames 里的自定义名称。只影响显示，cwd / key / 会话都不变。
 */
export function applyProjectSettings(projects: SidebarProject[], names: Record<string, string>, hidden: string[]): SidebarProject[] {
  const hiddenKeys = new Set(hidden);
  let changed = hiddenKeys.size > 0;
  const next = projects.flatMap((project) => {
    if (hiddenKeys.has(project.key)) return [];
    const custom = names[project.key];
    if (!custom || custom === project.name) return [project];
    changed = true;
    return [{ ...project, name: custom }];
  });
  // 没有任何改动时保持原数组引用，下游 memo 才不会白跑一遍。
  return changed ? next : projects;
}

/**
 * 把「本窗口这次真正改动的字段」合并进磁盘上最新的偏好，而不是整份快照覆盖写。
 *
 * 所有 BrowserWindow 共用同一个 partition，`pi-sidebar-projects-v1` 是同一个 key：
 * 旧窗口点一次「展开项目」就把整份偏好写回去，把新窗口里刚写的 `hiddenProjects`
 * 一起抹掉——这就是「从侧栏移除后又出现」的另一条路径。分字段合并把损失限制在
 * 同一字段的并发（`expanded` 丢一条记录无害），跨字段互不覆盖。
 */
export function mergePreferencePatch(persisted: SidebarPreferences, previous: SidebarPreferences, next: SidebarPreferences): SidebarPreferences {
  let merged = persisted;
  for (const key of Object.keys(next) as (keyof SidebarPreferences)[]) {
    if (next[key] === previous[key]) continue;
    if (merged[key] === next[key]) continue;
    if (merged === persisted) merged = { ...persisted };
    (merged as Record<keyof SidebarPreferences, unknown>)[key] = next[key];
  }
  return merged;
}

export function moveProject(keys: string[], source: string, target: string): string[] {
  const from = keys.indexOf(source);
  const to = keys.indexOf(target);
  if (from < 0 || to < 0 || from === to) return keys;
  const next = [...keys];
  next.splice(to, 0, next.splice(from, 1)[0]);
  return next;
}

export function parseSidebarPreferences(value: string | null): SidebarPreferences {
  try {
    const data: unknown = JSON.parse(value ?? "null");
    if (!data || typeof data !== "object") return defaultSidebarPreferences;
    const saved = data as Partial<SidebarPreferences>;
    return {
      paths: Array.isArray(saved.paths) ? saved.paths.filter((path): path is string => typeof path === "string" && !!path.trim()) : [],
      expanded: saved.expanded && typeof saved.expanded === "object" && !Array.isArray(saved.expanded)
        ? Object.fromEntries(Object.entries(saved.expanded).filter(([, open]) => typeof open === "boolean")) : {},
      explorerOpen: typeof saved.explorerOpen === "boolean" ? saved.explorerOpen : true,
      sortMode: saved.sortMode === "recent" || saved.sortMode === "manual" ? saved.sortMode : "name",
      projectOrder: Array.isArray(saved.projectOrder)
        ? [...new Set(saved.projectOrder.filter((key): key is string => typeof key === "string"))] : [],
      autoCollapse: typeof saved.autoCollapse === "boolean" ? saved.autoCollapse : true,
      projectAsideOpen: saved.projectAsideOpen === true,
      projectNames: saved.projectNames && typeof saved.projectNames === "object" && !Array.isArray(saved.projectNames)
        ? Object.fromEntries(Object.entries(saved.projectNames).filter(([key, name]) => !!key && typeof name === "string" && !!name.trim())) : {},
      hiddenProjects: Array.isArray(saved.hiddenProjects)
        ? [...new Set(saved.hiddenProjects.filter((key): key is string => typeof key === "string" && !!key))] : [],
    };
  } catch {
    return defaultSidebarPreferences;
  }
}
