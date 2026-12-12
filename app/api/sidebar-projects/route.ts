import { NextResponse } from "../../../lib/next-server-shim.ts";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
  defaultSidebarPreferences,
  mergeSidebarPreferencePatch,
  readSidebarPreferences,
  validateSidebarPreferencesPatch,
  writeSidebarPreferences,
  type SidebarPreferences,
} from "../../../lib/sidebar-preferences.ts";
import { errorMessage, getRequestId, jsonError, logApiError } from "../../../lib/api-error.ts";

export const dynamic = "force-dynamic";

/**
 * GET  /api/sidebar-projects  → 磁盘上的侧栏偏好（`source: "none"` = 还没落过盘）
 * PUT  /api/sidebar-projects  → body `{ patch, base? }`：patch 只带本窗口改动的字段，
 *                              base 是这些字段在本窗口的同步基线（服务端据此把改动拆成
 *                              「新增 / 删除」再合到磁盘最新值上，两个窗口同时加项目都不丢）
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
    return NextResponse.json(
      {
        preferences: stored ?? defaultSidebarPreferences,
        source: stored ? "disk" : "none",
      },
      { headers: { "x-request-id": requestId } },
    );
  } catch (error) {
    logApiError({ route: "/api/sidebar-projects", method: "GET", requestId, error });
    return jsonError(req, 500, errorMessage(error));
  }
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

    const agentDir = getAgentDir();
    const stored = readSidebarPreferences(agentDir) ?? defaultSidebarPreferences;
    const merged: SidebarPreferences = mergeSidebarPreferencePatch(stored, base, patch ?? {});
    const saved = writeSidebarPreferences(agentDir, merged);
    return NextResponse.json(
      { preferences: saved, source: "disk" },
      { headers: { "x-request-id": requestId } },
    );
  } catch (error) {
    logApiError({ route: "/api/sidebar-projects", method: "PUT", requestId, error });
    return jsonError(req, 500, errorMessage(error));
  }
}
