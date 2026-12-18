/**
 * File-access policy, owned by the Agent Host.
 *
 * Allowed roots are derived from pi session cwds (plus `~/pi-cwd-*` scratch
 * dirs and cwds explicitly registered when a session starts). Every file
 * read/write in the Next file API must pass through `authorizePath`; Next only
 * performs the actual IO on the canonical path returned here.
 */
import { readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
// NOTE: 这里刻意不 import `./sdk-adapter.ts`：那个模块顶层 `export * from
// "@earendil-works/pi-coding-agent"`，第一次 import 要 ~1.3 s。文件树第一次展开
// 就走这条链（/api/files → lib/host-files → allowed-roots），过去用户为此等 2.4 s。
// 现在只需要「会话目录里的 cwd 集合」，用 session-cwds 直接读 header。
import { getAgentDir } from "./agent-dir.ts";
import { listSessionCwds } from "./session-cwds.ts";
import { readDesktopSettings } from "../lib/desktop-settings.ts";
import { readSidebarPreferences } from "../lib/sidebar-preferences-store.ts";
import { validateAgentCwd, validateWritablePath } from "../lib/path-policy.ts";
import { isWindowsAbsolutePath } from "../lib/path-text.ts";

export type FileAccessOp = "read" | "write" | "list";

export class AccessDeniedError extends Error {
  constructor(message = "Access denied") {
    super(message);
    this.name = "AccessDeniedError";
  }
}

/**
 * 30 s，而不是 5 s：roots 的失效有**显式**通道（会话启动时 `addAllowedRoot`、
 * 切项目时 `setActiveScope` 都会把缓存清掉），TTL 只是"磁盘被外部改动"的兜底。
 * 5 s 的代价是实测可见的：应用起来 20 s 后再点第一个文件夹，缓存早过期，
 * 于是重新扫 671 个 session header + 串行 realpath，第一次点击 194 ms。
 */
const ALLOWED_ROOTS_TTL_MS = 30_000;
/** 项目隔离开关的缓存：改设置后几秒内生效，省掉每个请求一次读盘。 */
const ISOLATION_TTL_MS = 2_000;

let cachedRoots: { roots: Set<string>; expiresAt: number } | null = null;
const extraRoots = new Set<string>();

/** 「当前项目」：Next 侧切换活动会话时上报，隔离开启时它就是唯一允许的根。 */
let activeScope: string | null = null;

let isolationCache: { value: boolean; expiresAt: number } | null = null;

export function setActiveScope(cwd: string | null): void {
  activeScope = typeof cwd === "string" && cwd.trim() ? cwd.trim() : null;
}

export function getActiveScope(): string | null {
  return activeScope;
}

/** 项目隔离是否开启（desktop-settings.json，默认关）。 */
export function isProjectIsolationEnabled(): boolean {
  const now = Date.now();
  if (isolationCache && isolationCache.expiresAt > now) return isolationCache.value;
  let value = false;
  try {
    value = readDesktopSettings(getAgentDir()).projectIsolation === true;
  } catch {
    value = false;
  }
  isolationCache = { value, expiresAt: now + ISOLATION_TTL_MS };
  return value;
}

/** 测试用：丢掉缓存值。 */
export function resetIsolationCache(): void {
  isolationCache = null;
  activeScope = null;
}

/**
 * `realpath` removes symlinks and resolves macOS `/var` → `/private/var`.
 * A root that does not exist yet (project added before first session) is kept
 * as an absolute path; authorization will fail-closed until it exists.
 */
async function canonicalRoot(root: string): Promise<string> {
  try {
    return await realpath(root);
  } catch {
    return path.resolve(root);
  }
}

/** Register a cwd immediately (new/live sessions may not be flushed yet). */
export function addAllowedRoot(cwd: string): void {
  const trimmed = cwd.trim();
  if (!trimmed) return;
  extraRoots.add(trimmed);
  cachedRoots = null;
}

/** 在飞的扫描：并发调用共用一次（预热与真实请求撞车时不再各扫一遍）。 */
let inflightRoots: Promise<Set<string>> | null = null;

export async function getAllowedRoots(): Promise<Set<string>> {
  const now = Date.now();
  if (cachedRoots && cachedRoots.expiresAt > now) return cachedRoots.roots;
  if (inflightRoots) return inflightRoots;
  inflightRoots = computeAllowedRoots().finally(() => {
    inflightRoots = null;
  });
  return inflightRoots;
}

async function computeAllowedRoots(): Promise<Set<string>> {
  const rawRoots = new Set<string>();
  try {
    for (const cwd of await listSessionCwds()) {
      // Reject dangerous legacy/tampered headers; allow home so an existing
      // session rooted there stays browsable.
      if (!validateAgentCwd(cwd, { allowHome: true })) rawRoots.add(cwd);
    }
  } catch {
    // Unreadable session store: fall back to explicit roots only.
  }

  for (const root of extraRoots) rawRoots.add(root);
  try {
    // 侧栏里用户显式添加的项目（含刚建好、还没会话的空项目）也要是允许根，
    // 否则 host 一重启、会话头还没落盘时，右侧文件面板就报「无权访问」。
    // 不做 validateAgentCwd 过滤：那是拦会话头的脏数据，而这里是用户亲手选的目录
    // （/var/www、macOS 临时目录等合法项目会被系统目录黑名单误杀）。
    for (const cwd of readSidebarPreferences(getAgentDir())?.paths ?? []) {
      if (cwd.trim()) rawRoots.add(cwd.trim());
    }
  } catch {
  }

  try {
    const home = homedir();
    const names = await readdir(home);
    for (const name of names) {
      if (/^pi-cwd-\d{8}$/.test(name)) rawRoots.add(path.join(home, name));
    }
  } catch {
    // ignore unreadable home
  }

  // Canonicalize roots before caching: on macOS `/var/...` and
  // `/private/var/...` are the same location, and a target's realpath would
  // otherwise never match the raw root. This is the root-cause fix for the
  // cross-platform AccessDeniedError; no path-prefix bypass is needed.
  // realpath 是 I/O：串行等 30 个 root 就是上百毫秒，正好是"第一次展开"剩下的那段。
  const roots = new Set(await Promise.all([...rawRoots].map(canonicalRoot)));

  cachedRoots = { roots, expiresAt: Date.now() + ALLOWED_ROOTS_TTL_MS };
  return roots;
}

export function isPathAllowed(target: string, allowedRoots: Set<string>): boolean {
  for (const root of allowedRoots) {
    const useWindowsRules = isWindowsAbsolutePath(target) || isWindowsAbsolutePath(root);
    const resolver = useWindowsRules ? path.win32 : path;
    const sep = useWindowsRules ? "\\" : path.sep;
    const normalized = resolver.resolve(target);
    const normalizedRoot = resolver.resolve(root);
    const comparable = useWindowsRules ? normalized.toLowerCase() : normalized;
    const comparableRoot = useWindowsRules ? normalizedRoot.toLowerCase() : normalizedRoot;
    const rootWithSep = comparableRoot.endsWith(sep) ? comparableRoot : comparableRoot + sep;
    if (comparable === comparableRoot || comparable.startsWith(rootWithSep)) {
      return true;
    }
  }
  return false;
}

/**
 * Canonicalize and authorize a path.
 *
 * - read/list: the target must exist and its realpath must be inside a root.
 * - write: the target may be new; its parent must resolve inside a root, and
 *   the existing writable-path policy (.git, .env, node_modules) applies.
 * - 项目隔离开启时，除了上面的全局根，路径还必须落在「当前项目」内
 *   （`scope` 优先，其次 Next 上报的 activeScope）。没有范围就拒绝：隔离
 *   失败时必须 fail-closed，不能回落成「全世界可读」。
 */
export async function authorizePath(
  target: string,
  op: FileAccessOp,
  scope?: string | null,
): Promise<string> {
  let realPath: string;

  if (op === "write") {
    try {
      realPath = await realpath(target);
    } catch {
      /*
       * 父目录也可能还不存在：上传附件第一次落到一个新目录（.pi/attachments）
       * 时，只有真正的 writeFile 才会 mkdir，而授权发生在那之前。
       *
       * 以前这里只 realpath 一层父目录，失败就抛 "Parent directory is not
       * accessible"，被 lib/host-files 映射成 404「文件不存在：<目标>」——
       * 人看到的是"图没贴上"，实际是授权在文件创建之前就否掉了。
       *
       * 现在向上找到最近的**已存在**祖先，再把剩下的段按字面拼回去：
       * 用已存在的真实路径做根校验，未创建的那几段只能是普通名字
       * （下面显式拒绝 .. 与空段，避免用 "a/../../etc" 这类拼法把授权
       * 骗到别处）。真正落到盘上时仍由路由 mkdir + writeFile 完成。
       */
      const missing: string[] = [];
      let cursor = path.dirname(target);
      let realParent: string | null = null;
      for (let depth = 0; depth < 64; depth++) {
        try {
          realParent = await realpath(cursor);
          break;
        } catch {
          const parent = path.dirname(cursor);
          /* 到卷根还解不开：真的没有可用祖先，维持原来的拒绝。 */
          if (parent === cursor) break;
          const segment = path.basename(cursor);
          if (!segment || segment === ".." || segment === ".") {
            throw new AccessDeniedError("Parent directory is not accessible");
          }
          missing.unshift(segment);
          cursor = parent;
        }
      }
      if (realParent === null) {
        throw new AccessDeniedError("Parent directory is not accessible");
      }
      realPath = path.join(realParent, ...missing, path.basename(target));
    }
    const writeError = validateWritablePath(realPath);
    if (writeError) throw new AccessDeniedError(writeError);
  } else {
    try {
      realPath = await realpath(target);
    } catch {
      throw new AccessDeniedError("Path is not accessible");
    }
  }

  const roots = await getAllowedRoots();
  if (!isPathAllowed(realPath, roots)) {
    throw new AccessDeniedError("Path is outside the allowed roots");
  }

  if (isProjectIsolationEnabled()) {
    const effective = (typeof scope === "string" && scope.trim() ? scope.trim() : null) ?? activeScope;
    if (!effective) {
      throw new AccessDeniedError("Project isolation is on but no current project is known");
    }
    const scopedRoot = await canonicalRoot(effective);
    if (!isPathAllowed(realPath, new Set([scopedRoot]))) {
      throw new AccessDeniedError("Project isolation is on: path is outside the current project");
    }
  }
  return realPath;
}
