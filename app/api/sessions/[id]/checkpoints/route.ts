import { NextResponse } from "../../../../../lib/next-server-shim.ts";
import { resolveSessionPath, getHeaderAsync } from "../../../../../lib/session-reader.ts";
import { validateRequestOrigin } from "../../../../../lib/auth-policy.ts";
import { errorMessage, getRequestId, jsonError, logApiError } from "../../../../../lib/api-error.ts";
import {
  applyRestore,
  captureSessionCheckpoint,
  findCheckpointForLeaf,
  planRestore,
  readCheckpointStore,
  type SessionCheckpoint,
} from "../../../../../lib/session-checkpoints.ts";

export const dynamic = "force-dynamic";

/** 响应里最多列多少条路径：确认框只需要"看得见有一堆"，不需要整棵树。 */
const PATH_SAMPLE_LIMIT = 40;

interface SessionCwd {
  filePath: string;
  cwd: string;
}

async function resolveCwd(id: string): Promise<SessionCwd | null> {
  const filePath = await resolveSessionPath(id);
  if (!filePath) return null;
  const header = await getHeaderAsync(filePath);
  if (!header?.cwd) return null;
  return { filePath, cwd: header.cwd };
}

function publicEntry(entry: SessionCheckpoint) {
  return {
    id: entry.id,
    leafId: entry.leafId,
    createdAt: entry.createdAt,
    dirtyFiles: entry.dirtyFiles,
  };
}

/**
 * GET /api/sessions/[id]/checkpoints?leafId=...
 *
 * 撤回之后 UI 要判断「这一轮有没有可回滚文件的快照」——有才显示按钮，
 * 没有就别给一个点下去什么都不会发生的入口。
 */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const requestId = getRequestId(req);
  try {
    const leafParam = new URL(req.url).searchParams.get("leafId");
    const leafId = leafParam === null || leafParam === "root" ? null : leafParam;
    const store = readCheckpointStore(id);
    const match = findCheckpointForLeaf(store, leafId);
    return NextResponse.json(
      {
        cwd: store.cwd,
        checkpoints: store.entries.map(publicEntry),
        forLeaf: match ? publicEntry(match) : null,
      },
      { headers: { "x-request-id": requestId } },
    );
  } catch (error) {
    logApiError({ route: "/api/sessions/[id]/checkpoints", method: "GET", requestId, error, params: { id } });
    return jsonError(req, 500, errorMessage(error));
  }
}

/**
 * POST /api/sessions/[id]/checkpoints
 *   { action: "capture", leafId }  —— 发消息前拍快照（客户端 fire-and-forget）
 *   { action: "diff", leafId }     —— 回滚前先看会动哪些文件
 *   { action: "restore", leafId }  —— 真正回滚
 *
 * cwd 一律取会话文件里记的那个（服务端真相），不接受客户端传路径。
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const requestId = getRequestId(req);
  const originError = validateRequestOrigin(req);
  if (originError) return jsonError(req, 403, originError);
  try {
    const body = (await req.json()) as {
      action?: string;
      leafId?: string | null;
    };
    const action = body?.action;
    if (action !== "capture" && action !== "diff" && action !== "restore") {
      return jsonError(req, 400, "action must be capture | diff | restore");
    }
    const leafId =
      body.leafId === undefined || body.leafId === null || body.leafId === "root"
        ? null
        : String(body.leafId);
    if (leafId !== null && !leafId.trim()) return jsonError(req, 400, "leafId must be a string or null");

    const target = await resolveCwd(id);
    if (!target) return jsonError(req, 404, "Session not found");

    if (action === "capture") {
      // 快照失败（不是 git 仓库 / 工作区干净 / git 报错）不是错误：
      // 撤回照样能用，只是没有文件回滚。
      const entry = await captureSessionCheckpoint({ sessionId: id, cwd: target.cwd, leafId });
      return NextResponse.json(
        { captured: entry ? publicEntry(entry) : null },
        { headers: { "x-request-id": requestId } },
      );
    }

    const store = readCheckpointStore(id);
    const checkpoint = findCheckpointForLeaf(store, leafId);
    if (!checkpoint) {
      return NextResponse.json(
        { checkpoint: null, restore: [], remove: [] },
        { headers: { "x-request-id": requestId } },
      );
    }

    const plan = await planRestore(target.cwd, checkpoint.commit);
    if (action === "diff") {
      return NextResponse.json(
        {
          checkpoint: publicEntry(checkpoint),
          restore: plan.restore,
          remove: plan.remove,
          truncated:
            plan.restore.length + plan.remove.length > PATH_SAMPLE_LIMIT
              ? PATH_SAMPLE_LIMIT
              : null,
        },
        { headers: { "x-request-id": requestId } },
      );
    }

    const result = await applyRestore(target.cwd, plan);
    return NextResponse.json(
      {
        checkpoint: publicEntry(checkpoint),
        restored: result.restored.slice(0, PATH_SAMPLE_LIMIT),
        removed: result.removed.slice(0, PATH_SAMPLE_LIMIT),
        failed: result.failed.slice(0, PATH_SAMPLE_LIMIT),
      },
      { headers: { "x-request-id": requestId } },
    );
  } catch (error) {
    logApiError({ route: "/api/sessions/[id]/checkpoints", method: "POST", requestId, error, params: { id } });
    return jsonError(req, 500, errorMessage(error));
  }
}
