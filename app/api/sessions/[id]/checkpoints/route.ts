import { NextResponse } from "../../../../../lib/next-server-shim.ts";
import { resolveSessionPath, getHeaderAsync } from "../../../../../lib/session-reader.ts";
import { validateRequestOrigin } from "../../../../../lib/auth-policy.ts";
import { errorMessage, getRequestId, jsonError, logApiError } from "../../../../../lib/api-error.ts";
import {
  applyRestore,
  captureSessionCheckpoint,
  checkpointKind,
  findCheckpointById,
  findCheckpointForLeaf,
  planRestore,
  readCheckpointStore,
  type SessionCheckpoint,
} from "../../../../../lib/session-checkpoints.ts";
import {
  applyAttributedRollback,
  findAttributedRollback,
} from "../../../../../lib/file-writes.ts";
import { relative, resolve } from "node:path";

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
    kind: checkpointKind(entry),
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
    const params = new URL(req.url).searchParams;
    const leafParam = params.get("leafId");
    const leafId = leafParam === null || leafParam === "root" ? null : leafParam;
    const chain = (params.get("chain") ?? "").split(",").map((item) => item.trim()).filter(Boolean);
    const store = readCheckpointStore(id);
    const match = findCheckpointForLeaf(store, leafId, chain);
    const target = await resolveCwd(id);
    const attributed = target
      ? findAttributedRollback({ sessionId: id, leafId, cwd: target.cwd, chain })
      : null;
    return NextResponse.json(
      {
        cwd: store.cwd,
        checkpoints: store.entries.map(publicEntry),
        forLeaf: match ? publicEntry(match) : null,
        rollbackAvailable: Boolean(match || attributed),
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
      checkpointId?: string;
      chain?: unknown;
    };
    const action = body?.action;
    if (
      action !== "capture" &&
      action !== "diff" &&
      action !== "restore" &&
      action !== "undo-restore"
    ) {
      return jsonError(req, 400, "action must be capture | diff | restore | undo-restore");
    }
    const leafId =
      body.leafId === undefined || body.leafId === null || body.leafId === "root"
        ? null
        : String(body.leafId);
    if (leafId !== null && !leafId.trim()) return jsonError(req, 400, "leafId must be a string or null");
    const chain = Array.isArray(body.chain)
      ? body.chain.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      : [];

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

    /* 撤销回滚：把工作区写回「回滚之前拍的那张 pre-restore」。
       只认本会话 manifest 里登记过的 id，外部 commit 一律拿不到。 */
    if (action === "undo-restore") {
      const checkpointId = typeof body.checkpointId === "string" ? body.checkpointId.trim() : "";
      if (!checkpointId) return jsonError(req, 400, "checkpointId is required");
      const preRestore = findCheckpointById(store, checkpointId);
      if (!preRestore || checkpointKind(preRestore) !== "pre-restore") {
        return jsonError(req, 404, "pre-restore checkpoint not found");
      }
      const undoPlan = await planRestore(target.cwd, preRestore.commit);
      const undoResult = await applyRestore(target.cwd, undoPlan);
      return NextResponse.json(
        {
          checkpoint: publicEntry(preRestore),
          restored: undoResult.restored.slice(0, PATH_SAMPLE_LIMIT),
          removed: undoResult.removed.slice(0, PATH_SAMPLE_LIMIT),
          failed: undoResult.failed.slice(0, PATH_SAMPLE_LIMIT),
          undo: null,
        },
        { headers: { "x-request-id": requestId } },
      );
    }

    const checkpoint = findCheckpointForLeaf(store, leafId, chain);
    /**
     * 优先走归属日志：只反打本会话这一轮的 hunk，同项目别的会话的未提交改动原样保留。
     * 非 git 仓库 / 工作区无快照时，归属日志是唯一能回滚的来源，所以不再要求必须有快照。
     */
    const attributed = findAttributedRollback({
      sessionId: id,
      leafId: checkpoint?.leafId ?? leafId,
      cwd: target.cwd,
      chain,
    });
    if (!checkpoint && !attributed) {
      return NextResponse.json(
        { checkpoint: null, restore: [], remove: [], available: false },
        { headers: { "x-request-id": requestId } },
      );
    }
    const root = resolve(target.cwd);
    const shownPath = (path: string) => relative(root, path) || path;
    const plan = attributed || !checkpoint ? null : await planRestore(target.cwd, checkpoint.commit);
    const planRestorePaths = attributed
      ? attributed.filter((entry) => entry.before !== null).map((entry) => shownPath(entry.path))
      : plan!.restore;
    const planRemovePaths = attributed
      ? attributed.filter((entry) => entry.before === null).map((entry) => shownPath(entry.path))
      : plan!.remove;
    if (action === "diff") {
      return NextResponse.json(
        {
          checkpoint: checkpoint ? publicEntry(checkpoint) : null,
          restore: planRestorePaths,
          remove: planRemovePaths,
          available: planRestorePaths.length + planRemovePaths.length > 0,
          truncated:
            planRestorePaths.length + planRemovePaths.length > PATH_SAMPLE_LIMIT
              ? PATH_SAMPLE_LIMIT
              : null,
        },
        { headers: { "x-request-id": requestId } },
      );
    }

    // 覆盖之前先把「现在」也拍下来：回滚这一步本身就是不可逆的，
    // 拍到这张 pre-restore 之后，「撤销回滚」才有一份可回的去处。
    const preRestore = await captureSessionCheckpoint({
      sessionId: id,
      cwd: target.cwd,
      leafId,
      kind: "pre-restore",
      ...(checkpoint ? { forCheckpoint: checkpoint.commit } : {}),
    });

    if (attributed) {
      const result = await applyAttributedRollback(target.cwd, attributed);
      return NextResponse.json(
        {
          checkpoint: checkpoint ? publicEntry(checkpoint) : null,
          restored: result.restored.slice(0, PATH_SAMPLE_LIMIT),
          removed: result.removed.slice(0, PATH_SAMPLE_LIMIT),
          failed: result.skipped.map((item) => `${item.path} (${item.reason})`).slice(0, PATH_SAMPLE_LIMIT),
          undo: preRestore ? publicEntry(preRestore) : null,
        },
        { headers: { "x-request-id": requestId } },
      );
    }
    const result = await applyRestore(target.cwd, plan!);
    return NextResponse.json(
      {
        checkpoint: checkpoint ? publicEntry(checkpoint) : null,
        restored: result.restored.slice(0, PATH_SAMPLE_LIMIT),
        removed: result.removed.slice(0, PATH_SAMPLE_LIMIT),
        failed: result.failed.slice(0, PATH_SAMPLE_LIMIT),
        undo: preRestore ? publicEntry(preRestore) : null,
      },
      { headers: { "x-request-id": requestId } },
    );
  } catch (error) {
    logApiError({ route: "/api/sessions/[id]/checkpoints", method: "POST", requestId, error, params: { id } });
    return jsonError(req, 500, errorMessage(error));
  }
}
