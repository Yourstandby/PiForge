import { NextResponse } from "../../../lib/next-server-shim.ts";
import { existsSync, statSync } from "fs";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
  addProjectPathToPreferences,
  defaultSidebarPreferences,
  mergeSidebarPreferencePatch,
  pruneMissingProjectPaths,
  validateSidebarPreferencesPatch,
  type SidebarPreferences,
} from "../../../lib/sidebar-preferences.ts";
import {
  readSidebarPreferences,
  writeSidebarPreferences,
} from "../../../lib/sidebar-preferences-store.ts";
import { errorMessage, getRequestId, jsonError, logApiError } from "../../../lib/api-error.ts";
import { registerHostAllowedRoot } from "../../../lib/host-files.ts";

export const dynamic = "force-dynamic";

/** 目录是否存在：目录被删/改名后留在列表里的空项目应该消失，而不是变成幽灵行。 */
function directoryExists(target: string): boolean {
  try {
    return existsSync(target) && statSync(target).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 目录存在性检查的进程内状态。
 *
 * 两次理由：
 *   1. statSync 每个 path 一次，网络盘/WSL 上会顶住一次 GET；30 秒内的重复
 *      GET（多窗口轮着拉）直接复用上次结果。
 *   2. 一次 stat 失败不能下结论。记下「第一次发现缺失」的 path，下一次检查仍然
 *      缺失才移出列表——外接盘没挂、网络盘抖一下都不该让项目凭空消失。
 */
const PRUNE_INTERVAL_MS = 30_000;
const pruneState = new Map<string, { checkedAt: number; missing: Set<string> }>();

/**
 * GET  /api/sidebar-projects  → 磁盘上的侧栏偏好（`source: "none"` = 还没落过盘）
 * PUT  /api/sidebar-projects  → 两种写法：
 *        `{ patch, base? }`  字段级补丁 + 本窗口基线（默认入口，见 useSidebarPreferences）
 *        `{ addPaths: [...] }` 增量添加一个项目目录（不需要基线，服务端在自己最新的
 *                              快照上并集，两个窗口同时加各自的项目都不会互相覆盖）
 *
 * 侧栏项目列表过去只存在渲染进程 localStorage，dev 版换端口（origin 变）或
 * 另一个窗口整份回写都会让它整份消失，用户看到的就是「加完项目看不到」。
 * 落盘位置与 project-settings.json 一致：agent 目录，不碰项目目录，避免触发项目信任。
 */
export async function GET(req: Request) {
  const requestId = getRequestId(req);
  try {
    const agentDir = getAgentDir();
    const stored = readSidebarPreferences(agentDir);
    if (!stored) {
      return NextResponse.json(
        { preferences: defaultSidebarPreferences, source: "none", removedPaths: [] },
        { headers: { "x-request-id": requestId } },
      );
    }
    const now = Date.now();
    const state = pruneState.get(agentDir);
    if (state && now - state.checkedAt < PRUNE_INTERVAL_MS) {
      return NextResponse.json(
        { preferences: stored, source: "disk", removedPaths: [] },
        { headers: { "x-request-id": requestId } },
      );
    }
    const pruned = pruneMissingProjectPaths(stored, directoryExists, { previouslyMissing: state?.missing });
    pruneState.set(agentDir, { checkedAt: now, missing: new Set(pruned.missing) });
    const preferences = pruned.removed.length > 0 ? writeSidebarPreferences(agentDir, pruned.preferences) : stored;
    return NextResponse.json(
      { preferences, source: "disk", removedPaths: pruned.removed },
      { headers: { "x-request-id": requestId } },
    );
  } catch (error) {
    logApiError({ route: "/api/sidebar-projects", method: "GET", requestId, error });
    return jsonError(req, 500, errorMessage(error));
  }
}

/** 新加入侧栏的项目目录立刻登记为 Host 允许根（否则第一次点开右侧就 403）。 */
async function registerAddedPaths(
  before: SidebarPreferences,
  after: SidebarPreferences,
): Promise<void> {
  const added = after.paths.filter((path) => !before.paths.includes(path));
  await Promise.all(added.map((path) => registerHostAllowedRoot(path)));
}

export async function PUT(req: Request) {
  const requestId = getRequestId(req);
  try {
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return jsonError(req, 400, "Body must be JSON");
    }
    const envelope = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
    const agentDir = getAgentDir();
    const stored = readSidebarPreferences(agentDir) ?? defaultSidebarPreferences;

    // 增量添加：只表达「这个目录要出现在列表里」，不需要任何基线。
    if ("addPaths" in envelope) {
      const addPaths = envelope.addPaths;
      if (!Array.isArray(addPaths) || addPaths.some((path) => typeof path !== "string" || !path.trim())) {
        return jsonError(req, 400, "addPaths must be an array of non-empty strings");
      }
      let preferences = stored;
      for (const cwd of addPaths as string[]) preferences = addProjectPathToPreferences(preferences, cwd);
      const saved = preferences === stored ? stored : writeSidebarPreferences(agentDir, preferences);
      await registerAddedPaths(stored, saved);
      return NextResponse.json(
        { preferences: saved, source: "disk", removedPaths: [] },
        { headers: { "x-request-id": requestId } },
      );
    }

    const patch = ("patch" in envelope ? envelope.patch : envelope) as Partial<SidebarPreferences> | undefined;
    const base = "base" in envelope && envelope.base && typeof envelope.base === "object" && !Array.isArray(envelope.base)
      ? (envelope.base as Partial<SidebarPreferences>)
      : null;
    const invalid = validateSidebarPreferencesPatch(patch);
    if (invalid) return jsonError(req, 400, invalid);
    if (base) {
      const invalidBase = validateSidebarPreferencesPatch(base);
      if (invalidBase) return jsonError(req, 400, `base: ${invalidBase}`);
    }

    const merged: SidebarPreferences = mergeSidebarPreferencePatch(stored, base, patch ?? {});
    const saved = writeSidebarPreferences(agentDir, merged);
    await registerAddedPaths(stored, saved);
    return NextResponse.json(
      { preferences: saved, source: "disk", removedPaths: [] },
      { headers: { "x-request-id": requestId } },
    );
  } catch (error) {
    logApiError({ route: "/api/sidebar-projects", method: "PUT", requestId, error });
    return jsonError(req, 500, errorMessage(error));
  }
}
