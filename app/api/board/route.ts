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
 * POST /api/board — { sessionId, text, kind?, refs?, assign?, name? }
 *
 * 人从协作面板写一条黑板（分配任务 / 答复 / 认领）。作者身份由 Host 写成 role=user，
 * 面板不传角色，也传不进去。
 *
 * `assign`（派活明细：席位 / 任务 / 文件）必须能从这里进来。少了它，结构化派活只有
 * 模型能用工具写 —— 面板既画不出「派给谁、碰哪些文件」的卡，端到端也造不出这类数据。
 * 校验仍然只有一处：Host 侧 collab-board.post 里的 checkAssignContract，这里不重复实现。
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
      /** [{seat, task, files?}]：派活明细。形状与长度由 Host 侧契约校验，这里只挡类型。 */
      assign?: unknown;
      /**
       * 交付策略：canonical / direct-pr / local-only × human / agent。
       * **必须成对给**，缺一个 Host 会拒 —— 半声明比不声明更危险
       * （人以为自己定过合并权限）。缺省两个都不传才算「未显式声明」。
       */
      deliveryMode?: unknown;
      mergeAuthority?: unknown;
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
      ...(Array.isArray(body.assign) ? { assign: body.assign } : {}),
      ...(typeof body.deliveryMode === "string" && body.deliveryMode.trim()
        ? { deliveryMode: body.deliveryMode.trim() }
        : {}),
      ...(typeof body.mergeAuthority === "string" && body.mergeAuthority.trim()
        ? { mergeAuthority: body.mergeAuthority.trim() }
        : {}),
      ...(typeof body.name === "string" && body.name.trim() ? { name: body.name.trim() } : {}),
    });
    return NextResponse.json(posted, { headers: { "x-request-id": requestId } });
  } catch (error) {
    return jsonAgentHostError(req, error, { route: "/api/board", method: "POST" });
  }
}
