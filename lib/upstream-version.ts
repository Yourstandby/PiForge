/**
 * 上游 pi 核心（@earendil-works/pi-coding-agent）版本检测。
 *
 * 桌面端只是官方 SDK 的壳：核心升级 = 换 SDK 版本后重打包。
 * 这里读本地已安装版本，并向 npm registry 查询最新版，用于底栏提示。
 * 网络不可达时静默降级（只显示本地版本）。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { compareVersions, isPrerelease, sortVersionsDesc } from "./version-compare.ts";

export { compareVersions } from "./version-compare.ts";

export const PI_CORE_PACKAGE = "@earendil-works/pi-coding-agent";
// npmjs 常被国内网络阻断，npmmirror 兜底；两者都失败才降级为"仅本地版本"。
const REGISTRY_URLS = [
  `https://registry.npmjs.org/${encodeURIComponent(PI_CORE_PACKAGE)}/latest`,
  `https://registry.npmmirror.com/${encodeURIComponent(PI_CORE_PACKAGE)}/latest`,
];
const CACHE_TTL_MS = 30 * 60 * 1000;
/** 失败后 60 秒内不再重试，避免设置面板反复卡在超时上 */
const FAILURE_TTL_MS = 60 * 1000;
const FETCH_TIMEOUT_MS = 6000;

export interface UpstreamVersionStatus {
  /** 本地 node_modules 中安装的版本 */
  local: string;
  /**
   * 核心是否被编进了 host bundle（打包版）。
   *
   * 真相来源是构建期注入的版本常量：只有 `scripts/bundle-agent-host.mjs`
   * 打包时才会 define 它。打包版换核心 = 换应用版本，UI 据此隐藏「选版本装包」。
   */
  packaged: boolean;
  /** registry 上的最新版本；查询失败为 null */
  latest: string | null;
  hasUpdate: boolean;
  checkedAt: number;
  error?: string;
}

interface CacheState {
  status: UpstreamVersionStatus | null;
  at: number;
}

const globalCache = globalThis as typeof globalThis & {
  __piforgeUpstreamVersionCache?: CacheState;
};
if (!globalCache.__piforgeUpstreamVersionCache) {
  globalCache.__piforgeUpstreamVersionCache = { status: null, at: 0 };
}

/**
 * 磁盘探测：只在「SDK 以真实 node_modules 布局存在」时有效（开发树、standalone）。
 * 打包版走不到这里，见 `readLocalPiVersion`。
 */
export function readInstalledPiVersionFromDisk(projectRoot = process.cwd()): string | null {
  try {
    const pkgPath = join(projectRoot, "node_modules", ...PI_CORE_PACKAGE.split("/"), "package.json");
    const raw = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: string };
    return typeof raw.version === "string" && raw.version.trim() ? raw.version.trim() : null;
  } catch {
    return null;
  }
}

/** 语义化版本判定：SDK 找不到自己的 package.json 时会返回占位 "0.0.0"，那不算数。 */
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

function normalizeVersion(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed === "0.0.0" || !SEMVER_RE.test(trimmed)) return null;
  return trimmed;
}

/**
 * 构建期注入的核心版本。
 *
 * 打包后 SDK 的 `VERSION` 是 `pkg.version || "0.0.0"`，而它靠 `import.meta.url`
 * 往上找自己的 package.json —— bundle 里没有，于是恒为 "0.0.0"（界面会显示
 * 「当前 0.0.0 · 有更新」）。真正的版本号只能由 `scripts/bundle-agent-host.mjs`
 * 在打包时 define 进来：`process.env.PIFORGE_PI_CORE_VERSION` 会被替换成字面量。
 * 未注入的来源（dev / node --test）读到真实环境变量（一般为空），自动走后面的兜底。
 */
function readBuildInjectedVersion(): string | null {
  return normalizeVersion(process.env.PIFORGE_PI_CORE_VERSION);
}

/**
 * 当前**生效**的核心版本（可能是用户装的 pi-core 资产）。
 *
 * 入口 wrapper 会读 `agent-host/pi-core/meta.json` 后设这个环境变量 —— pi-core
 * 可能是指向 userData 里某个版本的链接，所以它反映的是真正在跑的代码，
 * 优先级高于构建注入的内置版本。
 */
function readActiveCoreVersion(): string | null {
  return normalizeVersion(process.env.PIFORGE_PI_CORE_ACTIVE_VERSION);
}

/** 当前运行的核心是否来自打包内联（而非 node_modules）。 */
export function piCoreIsBundled(): boolean {
  return readBuildInjectedVersion() !== null;
}
/**
 * SDK 自己带的 `VERSION`（`pi-coding-agent/dist/config.ts` 导出）。
 *
 * 这是唯一能反映「此刻真正在跑的代码」的来源：打包版由 `scripts/bundle-agent-host.mjs`
 * 用 esbuild `packages: "bundle"` 把 SDK 内联进 agent-host bundle，产物里既没有
 * `@earendil-works/pi-coding-agent/package.json`，也没有这个包的 node_modules 目录。
 * 之前只探磁盘 → 打包版永远显示 `unknown`（设置页还会错报「上游最新 X（已同步）」）。
 */
async function readSdkBundledVersion(): Promise<string | null> {
  try {
    // 说明符必须是字面量：esbuild 只内联静态可解析的 import，
    // 用变量会被当成运行时 require，打包版里必然抛 MODULE_NOT_FOUND。
    const sdk = (await import("@earendil-works/pi-coding-agent")) as { VERSION?: unknown };
    return normalizeVersion(sdk.VERSION);
  } catch {
    return null;
  }
}

/**
 * 当前核心版本：SDK 自报优先，磁盘兜底（两种布局都能给出正确结果）。
 *
 * 先问 SDK 而不是先读 package.json，是因为磁盘上装了什么 ≠ 当前跑的是什么：
 * 用户点了「升级」之后新包已经落到 node_modules，但要重启才生效，
 * 这时报磁盘版本会让界面提前宣称新版本在跑。
 */
export async function readLocalPiVersion(projectRoot = process.cwd()): Promise<string> {
  return (
    readActiveCoreVersion() ??
    readBuildInjectedVersion() ??
    (await readSdkBundledVersion()) ??
    normalizeVersion(readInstalledPiVersionFromDisk(projectRoot)) ??
    "unknown"
  );
}

/** 版本列表缓存：与 latest 检查分开，选版本面板才需要全量列表。 */
interface VersionListState {
  list: PiCoreVersionList | null;
  at: number;
}

const listCache = globalThis as typeof globalThis & {
  __piforgePiCoreVersionListCache?: VersionListState;
};
if (!listCache.__piforgePiCoreVersionListCache) {
  listCache.__piforgePiCoreVersionListCache = { list: null, at: 0 };
}

/** 可切换的版本上限：registry 上该包数百个版本，面板只需要最近的一批。 */
const MAX_VERSIONS = 80;

/** 全部可切换版本（含预发布），供升级/降级选择器使用。 */
export interface PiCoreVersionList {
  local: string;
  /** 核心是否编进 host bundle（打包版）；打包版换核心 = 换应用版本。 */
  packaged: boolean;
  latest: string | null;
  /** 语义化降序，正式版与预发布混排（预发布由 UI 过滤） */
  versions: string[];
  /** 本地是否与 latest 相同 */
  upToDate: boolean;
  checkedAt: number;
  error?: string;
}

async function fetchVersionList(): Promise<string[] | null> {
  for (const url of REGISTRY_URLS.map((latest) => latest.replace(/\/latest$/, ""))) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      // abbreviated packument：只取版本清单，别把整份 metadata 拉下来。
      const response = await fetch(url, {
        signal: controller.signal,
        cache: "no-store",
        headers: { accept: "application/vnd.npm.install-v1+json" },
      });
      if (!response.ok) continue;
      const body = (await response.json()) as { versions?: Record<string, unknown> };
      const versions = body.versions ? Object.keys(body.versions) : [];
      if (versions.length > 0) return versions;
    } catch {
      // 换下一个源
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

export async function getPiCoreVersionList(force = false): Promise<PiCoreVersionList> {
  const cache = listCache.__piforgePiCoreVersionListCache!;
  const now = Date.now();
  if (!force && cache.list) {
    const ttl = cache.list.versions.length > 0 ? CACHE_TTL_MS : FAILURE_TTL_MS;
    if (now - cache.at < ttl) return cache.list;
  }

  const local = await readLocalPiVersion();
  const fetched = await fetchVersionList();
  // 拉不到就保留上一次的清单，别让面板变空。
  const raw = fetched ?? cache.list?.versions ?? [];
  const sorted = sortVersionsDesc(raw).slice(0, MAX_VERSIONS);
  const latest = cache.list?.latest ?? null;
  const list: PiCoreVersionList = {
    local,
    packaged: piCoreIsBundled(),
    latest: fetched ? sorted.find((version) => !isPrerelease(version)) ?? latest : latest,
    versions: sorted,
    upToDate: Boolean(latest && local !== "unknown" && local === latest),
    checkedAt: now,
    ...(fetched ? {} : { error: "registry unreachable" }),
  };
  cache.list = list;
  cache.at = now;
  return list;
}

async function fetchLatestVersion(): Promise<string | null> {
  for (const url of REGISTRY_URLS) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const response = await fetch(url, {
        signal: controller.signal,
        cache: "no-store",
        headers: { accept: "application/json" },
      });
      if (!response.ok) continue;
      const body = (await response.json()) as { version?: string };
      if (typeof body.version === "string") return body.version;
    } catch {
      // 换下一个源
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

export async function getUpstreamVersionStatus(force = false): Promise<UpstreamVersionStatus> {
  const cache = globalCache.__piforgeUpstreamVersionCache!;
  const now = Date.now();
  if (!force && cache.status) {
    const ttl = cache.status.latest ? CACHE_TTL_MS : FAILURE_TTL_MS;
    if (now - cache.at < ttl) return cache.status;
  }

  const local = await readLocalPiVersion();
  // 查询失败时保留上次成功拿到的版本，不要用 null 覆盖（否则面板会误报"无法连接"）
  const latest = (await fetchLatestVersion()) ?? cache.status?.latest ?? null;
  const status: UpstreamVersionStatus = {
    local,
    packaged: piCoreIsBundled(),
    latest,
    hasUpdate: Boolean(latest && local !== "unknown" && compareVersions(latest, local) > 0),
    checkedAt: now,
    ...(latest ? {} : { error: "registry unreachable" }),
  };
  cache.status = status;
  cache.at = now;
  return status;
}
