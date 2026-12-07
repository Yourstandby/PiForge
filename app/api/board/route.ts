import { NextResponse } from "../../../lib/next-server-shim.ts";
import { getRequestId, jsonError } from "../../../lib/api-error.ts";
import { validateRequestOrigin } from "../../../lib/auth-policy.ts";
import { getAgentHostClient } from "../../../lib/agent-host-client.ts";
import { jsonAgentHostError } from "../../../lib/agent-host-http.ts";

export const dynamic = "force-dynamic";

/** GET /api/board?sessionId=…&since=…&limit=… — 协作黑板的最近一页（面板轮询用）。 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const sessionId = url.searchParams.get("sessionId")?.trim() ?? "";
  if (!sessionId) {
    return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
  }
  const numeric = (key: string): number | null => {
    const raw = url.searchParams.get(key);
    if (raw === null) return null;
    const value = Number(raw);
    return Number.isFinite(value) ? value : null;
  };
  const since = numeric("since");
  const limit = numeric("limit");
  try {
    const page = await getAgentHostClient().call("board.read", {
      sessionId,
      ...(since !== null ? { since } : {}),
      ...(limit !== null ? { limit } : {}),
    });
    return NextResponse.json(page, { headers: { "x-request-id": getRequestId(req) } });
  } catch (error) {
    return jsonAgentHostError(req, error, { route: "/api/board", method: "GET" });
  }
}

/**
 * POST /api/board — { sessionId, text, kind?, refs?, name? }
 *
 * 人从协作面板写一条黑板（分配任务 / 答复 / 认领）。作者身份由 Host 写成 role=user，
 * 面板不传角色，也传不进去。
 */
export async function POST(req: Request) {
  const requestId = getRequestId(req);
  const originError = validateRequestOrigin(req);
  if (originError) return jsonError(req, 403, originError);
  try {
    const body = (await req.json()) as {
      sessionId?: string;
      text?: string;
      kind?: string;
      refs?: string[];
      name?: string;
      /** [{kind, path, name, size}]：人贴的图片/文件，只传路径不传内容。 */
      attachments?: unknown;
    };
    const sessionId = body?.sessionId?.trim();
    const text = body?.text?.trim();
    if (!sessionId) return jsonError(req, 400, "sessionId is required");
    if (!text) return jsonError(req, 400, "text is required");
    const posted = await getAgentHostClient().call("board.post", {
      sessionId,
      text,
      ...(body.kind ? { kind: body.kind } : {}),
      ...(Array.isArray(body.refs) ? { refs: body.refs } : {}),
      ...(Array.isArray(body.attachments) ? { attachments: body.attachments } : {}),
      ...(typeof body.name === "string" && body.name.trim() ? { name: body.name.trim() } : {}),
    });
    return NextResponse.json(posted, { headers: { "x-request-id": requestId } });
  } catch (error) {
    return jsonAgentHostError(req, error, { route: "/api/board", method: "POST" });
  }
}
