import { NextResponse } from "../../../../../lib/next-server-shim.ts";
import { resolveSessionPath, buildSessionContext, getSessionEntriesAsync, snapWindowStartToUser } from "../../../../../lib/session-reader.ts";
import { buildBranchTree } from "../../../../../lib/branch-tree.ts";
import { lastEntryIdOf, storedSessionLeaf } from "../../../../../lib/session-leaf-store.ts";
import { errorMessage, getRequestId, jsonError, logApiError } from "../../../../../lib/api-error.ts";

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const requestId = getRequestId(req);
  const url = new URL(req.url);
  const requestedLeafId = url.searchParams.get("leafId");

  try {
    const filePath = await resolveSessionPath(id);
    if (!filePath) {
      return jsonError(req, 404, "Session not found");
    }

    const entries = await getSessionEntriesAsync(filePath);
    const storedLeaf = storedSessionLeaf(id, lastEntryIdOf(entries));
    const leafId = requestedLeafId ?? (storedLeaf ? storedLeaf.leafId : undefined);
    const full = buildSessionContext(entries, leafId as string | null | undefined);
    const before = url.searchParams.get("before");
    if (!before) return NextResponse.json({ context: full });

    // 更早历史按需分页：before 是当前首屏/上一页第一条的 entryId。
    // 「首屏只取尾部 220 条」与这里用同一个页大小，上滚一次补一页。
    const end = full.entryIds.indexOf(before);
    const start = end > 0 ? snapWindowStartToUser(full.messages, Math.max(0, end - 220)) : 0;
    const context = end > 0 ? {
      ...full,
      messages: full.messages.slice(start, end),
      entryIds: full.entryIds.slice(start, end),
    } : { ...full, messages: [], entryIds: [] };
    const hasMore = start > 0;
    return NextResponse.json({
      context,
      hasMore,
      prevCursor: hasMore ? context.entryIds[0] ?? null : null,
      tree: buildBranchTree(entries as unknown as Array<Record<string, unknown>>),
    });
  } catch (error) {
    logApiError({ route: "/api/sessions/[id]/context", method: "GET", requestId, error, params: { id, leafId: requestedLeafId } });
    return jsonError(req, 500, errorMessage(error));
  }
}
