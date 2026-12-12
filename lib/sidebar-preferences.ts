/**
 * 侧栏项目偏好的唯一真源：`<agentDir>/sidebar-preferences.json`。
 *
 * 之前这份偏好只写在渲染进程的 localStorage 里，有两条必丢的路径：
 *   1. 多窗口：别的窗口整份写回就把本窗口刚加的项目抹掉（同一 origin 共用一份）。
 *   2. 换 origin：dev 版窗口加载 `http://127.0.0.1:<port>`，端口被占就换一个
 *      （electron/main.ts 的 choosePort），localStorage 立刻是一份空数据。
 * 两者在用户眼里都是「加完项目看不到 / 重启就没了」。
 *
 * 落盘位置和 project-settings.json 一致（agent 目录，不碰项目自身，否则会触发
 * 项目信任 409）。localStorage 降级为「首屏缓存 + 迁移来源」。
 */
import { existsSync, mkdirSync, readFileSync } from "fs";
import { dirname, join } from "path";
import { writeFileAtomic } from "./atomic-write.ts";
import { normalizeProjectPath } from "./project-color.ts";
import { projectRootOf } from "./project-root.ts";

export type ProjectSortMode = "name" | "recent" | "manual";

export interface SidebarPreferences {
  /** 用户显式添加的项目目录（含没有会话的空项目）。 */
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

export const SIDEBAR_PREFERENCES_FILENAME = "sidebar-preferences.json";

export const defaultSidebarPreferences: SidebarPreferences = {
  paths: [], expanded: {}, explorerOpen: true, sortMode: "name", projectOrder: [],
  autoCollapse: true, projectAsideOpen: false,
  projectNames: {}, hiddenProjects: [],
};

const SIDEBAR_PREFERENCE_KEYS = [
  "paths", "expanded", "explorerOpen", "sortMode", "projectOrder",
  "autoCollapse", "projectAsideOpen", "projectNames", "hiddenProjects",
] as const satisfies readonly (keyof SidebarPreferences)[];

function sanitizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(item);
  }
  return out;
}

function sanitizeBooleanRecord(value: unknown): Record<string, boolean> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, boolean> = {};
  for (const [key, open] of Object.entries(value as Record<string, unknown>)) {
    if (!key || typeof open !== "boolean") continue;
    out[key] = open;
  }
  return out;
}

function sanitizeNameRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [key, name] of Object.entries(value as Record<string, unknown>)) {
    if (!key || typeof name !== "string" || !name.trim()) continue;
    out[key] = name;
  }
  return out;
}

function sanitizeSortMode(value: unknown): ProjectSortMode {
  return value === "recent" || value === "manual" ? value : "name";
}

/** 把任意输入收敛成一份合法偏好：非法字段回落到默认值，而不是整份丢弃。 */
export function sanitizeSidebarPreferences(raw: unknown): SidebarPreferences {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return defaultSidebarPreferences;
  const saved = raw as Partial<Record<keyof SidebarPreferences, unknown>>;
  return {
    paths: sanitizeStringArray(saved.paths),
    expanded: sanitizeBooleanRecord(saved.expanded),
    explorerOpen: typeof saved.explorerOpen === "boolean" ? saved.explorerOpen : true,
    sortMode: sanitizeSortMode(saved.sortMode),
    projectOrder: sanitizeStringArray(saved.projectOrder),
    autoCollapse: typeof saved.autoCollapse === "boolean" ? saved.autoCollapse : true,
    projectAsideOpen: saved.projectAsideOpen === true,
    projectNames: sanitizeNameRecord(saved.projectNames),
    hiddenProjects: sanitizeStringArray(saved.hiddenProjects),
  };
}

/** 从 localStorage 的原始字符串解析；坏数据一律回落默认值。 */
export function parseSidebarPreferences(value: string | null): SidebarPreferences {
  try {
    return sanitizeSidebarPreferences(JSON.parse(value ?? "null"));
  } catch {
    return defaultSidebarPreferences;
  }
}

/** 两个偏好对象是否「显示等价」（字段浅比较，够用且不建临时对象）。 */
export function sameSidebarPreferences(left: SidebarPreferences, right: SidebarPreferences): boolean {
  return diffSidebarPreferences(left, right) === null;
}

function sameRecord(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const aKeys = Object.keys(a);
  if (aKeys.length !== Object.keys(b).length) return false;
  for (const key of aKeys) if (a[key] !== b[key]) return false;
  return true;
}

function sameArray(a: readonly unknown[], b: readonly unknown[]): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) if (a[index] !== b[index]) return false;
  return true;
}

function sameField<K extends keyof SidebarPreferences>(key: K, a: SidebarPreferences[K], b: SidebarPreferences[K]): boolean {
  if (key === "paths" || key === "projectOrder" || key === "hiddenProjects") {
    return sameArray(a as readonly unknown[], b as readonly unknown[]);
  }
  if (key === "expanded" || key === "projectNames") {
    return sameRecord(a as Record<string, unknown>, b as Record<string, unknown>);
  }
  return a === b;
}

/**
 * 本窗口相对上一次同步基线真正改动的字段。
 *
 * 只把改动字段写到磁盘是这套机制的核心：整份覆盖写会让另一窗口刚加的项目、
 * 刚做的重命名被一次「展开项目」带回去。
 */
export function diffSidebarPreferences(base: SidebarPreferences, next: SidebarPreferences): Partial<SidebarPreferences> | null {
  let patch: Partial<SidebarPreferences> | null = null;
  for (const key of SIDEBAR_PREFERENCE_KEYS) {
    if (sameField(key, base[key], next[key])) continue;
    const draft = patch ?? (patch = {});
    (draft as Record<string, unknown>)[key] = next[key];
  }
  return patch;
}

/** 把补丁字段覆盖到基线上（未出现在补丁里的字段保持磁盘上的最新值）。 */
export function applySidebarPreferencePatch(
  base: SidebarPreferences,
  patch: Partial<SidebarPreferences> | null | undefined,
): SidebarPreferences {
  if (!patch) return base;
  const merged: SidebarPreferences = { ...base };
  for (const key of SIDEBAR_PREFERENCE_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
    (merged as unknown as Record<string, unknown>)[key] = patch[key];
  }
  return sanitizeSidebarPreferences(merged);
}

/**
 * 把「本窗口 base→next 的改动」应用到磁盘上的最新值。
 *
 * 为什么不是简单的字段覆盖：`paths` / `hiddenProjects` / `projectOrder` 是累积集合，
 * 两个窗口各自加一个项目时，后写者的整份数组会把前一个项目抹掉——这正是
 * 「加完项目看不到」的另一条路径。带上 base（本窗口同步基线）就能把改动拆成
 * 「新增 / 删除」再合到磁盘最新值上，两边的新增都保得住。
 */
export function mergeSidebarPreferencePatch(
  stored: SidebarPreferences,
  base: Partial<SidebarPreferences> | null,
  patch: Partial<SidebarPreferences>,
): SidebarPreferences {
  let merged = stored;
  for (const key of SIDEBAR_PREFERENCE_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
    const nextValue = patch[key];
    const hasBase = !!base && Object.prototype.hasOwnProperty.call(base, key);
    let value: unknown = nextValue;
    if (hasBase) {
      const baseValue = base![key];
      if (Array.isArray(nextValue) && Array.isArray(baseValue)) {
        value = mergeStringList(stored[key] as string[], baseValue as string[], nextValue as string[]);
      } else if (isPlainRecord(nextValue) && isPlainRecord(baseValue)) {
        value = mergeLookup(stored[key] as Record<string, unknown>, baseValue, nextValue);
      }
    }
    if (merged === stored) merged = { ...stored };
    (merged as unknown as Record<string, unknown>)[key] = value;
  }
  return sanitizeSidebarPreferences(merged);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** 按 next 的顺序（本窗口的新增/删除都生效），再补上其它窗口新增而本窗口没动过的项。 */
function mergeStringList(disk: string[], base: string[], next: string[]): string[] {
  const baseSet = new Set(base);
  const seen = new Set(next);
  const out = [...next];
  for (const item of disk) {
    if (seen.has(item) || baseSet.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

/** 本窗口删掉的键删掉，本窗口真正改过的键覆盖，其余保持磁盘上的值。 */
function mergeLookup(disk: Record<string, unknown>, base: Record<string, unknown>, next: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...disk };
  for (const key of Object.keys(base)) {
    if (!(key in next)) delete out[key];
  }
  for (const [key, value] of Object.entries(next)) {
    if (base[key] === value) continue;
    out[key] = value;
  }
  return out;
}

/** 只保留请求体里出现且合法的偏好字段；类型不对的字段直接拒绝（返回错误文案）。 */
export function validateSidebarPreferencesPatch(body: unknown): string | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return "Body must be an object";
  const obj = body as Record<string, unknown>;
  for (const [key, value] of Object.entries(obj)) {
    if (!(SIDEBAR_PREFERENCE_KEYS as readonly string[]).includes(key)) {
      return `Unknown preference field: ${key}`;
    }
    switch (key) {
      case "paths":
      case "projectOrder":
      case "hiddenProjects":
        if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
          return `${key} must be an array of strings`;
        }
        break;
      case "expanded":
        if (!value || typeof value !== "object" || Array.isArray(value)) return "expanded must be an object";
        for (const open of Object.values(value as Record<string, unknown>)) {
          if (typeof open !== "boolean") return "expanded values must be booleans";
        }
        break;
      case "projectNames":
        if (!value || typeof value !== "object" || Array.isArray(value)) return "projectNames must be an object";
        for (const name of Object.values(value as Record<string, unknown>)) {
          if (typeof name !== "string") return "projectNames values must be strings";
        }
        break;
      case "sortMode":
        if (value !== "name" && value !== "recent" && value !== "manual") return "sortMode must be name | recent | manual";
        break;
      default:
        if (typeof value !== "boolean") return `${key} must be a boolean`;
    }
  }
  return null;
}

export function sidebarPreferencesPath(agentDir: string): string {
  return join(agentDir, SIDEBAR_PREFERENCES_FILENAME);
}

/** 磁盘上的偏好；文件不存在或损坏时返回 null（调用方据此决定是否做一次性迁移）。 */
export function readSidebarPreferences(agentDir: string): SidebarPreferences | null {
  const path = sidebarPreferencesPath(agentDir);
  if (!existsSync(path)) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return sanitizeSidebarPreferences(parsed);
  } catch {
    return null;
  }
}

export function writeSidebarPreferences(agentDir: string, preferences: SidebarPreferences): SidebarPreferences {
  const sanitized = sanitizeSidebarPreferences(preferences);
  const path = sidebarPreferencesPath(agentDir);
  mkdirSync(dirname(path), { recursive: true });
  writeFileAtomic(path, `${JSON.stringify(sanitized, null, 2)}\n`);
  return sanitized;
}

/** 项目的显示/隐藏键：与侧栏分组同一把尺子（项目根 + 平台归一化）。 */
export function sidebarProjectKey(cwd: string): string {
  return normalizeProjectPath(projectRootOf(cwd));
}

/**
 * 把 cwd 加进项目列表。
 *
 * 按项目根去重（同一目录的另一种写法不算两个项目），并撤销「从侧栏移除」：
 * 重新添加一个被藏起来的目录，用户预期就是它回来。没有任何变化时返回原对象，
 * 上游 memo 不会白跑。
 */
export function addProjectPathToPreferences(preferences: SidebarPreferences, cwd: string): SidebarPreferences {
  const raw = (cwd ?? "").trim();
  if (!raw) return preferences;
  const key = sidebarProjectKey(raw);
  const alreadyListed = preferences.paths.some((path) => sidebarProjectKey(path) === key);
  const hiddenProjects = preferences.hiddenProjects.filter((hidden) => hidden !== key);
  const unhidden = hiddenProjects.length !== preferences.hiddenProjects.length;
  if (alreadyListed && !unhidden) return preferences;
  return {
    ...preferences,
    paths: alreadyListed ? preferences.paths : [...preferences.paths, raw],
    hiddenProjects,
  };
}

/**
 * 目录已经不在的项目从列表里摘掉，并记进 hiddenProjects。
 *
 * 只动显示层：不删会话、不归档、不碰磁盘。目录哪天回来了，重新添加同一目录即可，
 * 那时 addProjectPathToPreferences 会把这条隐藏记录清掉。
 *
 * 判定函数是注入的：渲染进程没有 fs，这里也就能被单测覆盖。
 */
export function pruneMissingProjectPaths(
  preferences: SidebarPreferences,
  directoryExists: (path: string) => boolean,
  options: { previouslyMissing?: ReadonlySet<string> } = {},
): { preferences: SidebarPreferences; removed: string[]; missing: string[] } {
  const removed: string[] = [];
  const missing: string[] = [];
  const paths = preferences.paths.filter((path) => {
    if (directoryExists(path)) return true;
    // 一次 stat 失败不算数：外接盘没挂上、网络盘抖一下、WSL 还没起来，都会让
    // statSync 报错。只有「连续两次观测到缺失」才移出列表——列表里少一行空项目
    // 是可恢复的，但用户眼里它就是项目丢了。
    if (!options.previouslyMissing?.has(path)) {
      missing.push(path);
      return true;
    }
    removed.push(path);
    return false;
  });
  if (removed.length === 0) return { preferences, removed, missing };
  const hidden = new Set(preferences.hiddenProjects);
  for (const path of removed) hidden.add(sidebarProjectKey(path));
  return { preferences: { ...preferences, paths, hiddenProjects: [...hidden] }, removed, missing };
}
