import { NextResponse } from "../../../../../lib/next-server-shim.ts";
import { resolveSessionPath, buildSessionContext, getSessionEntriesAsync } from "../../../../../lib/session-reader.ts";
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
    const context = buildSessionContext(entries, leafId as string | null | undefined);

    return NextResponse.json({ context });
  } catch (error) {
    logApiError({ route: "/api/sessions/[id]/context", method: "GET", requestId, error, params: { id, leafId: requestedLeafId } });
    return jsonError(req, 500, errorMessage(error));
  }
}
