import { NextResponse } from "../../../lib/next-server-shim.ts";
import { getRequestId, jsonError } from "../../../lib/api-error.ts";
import { getAgentHostClient } from "../../../lib/agent-host-client.ts";
import { jsonAgentHostError } from "../../../lib/agent-host-http.ts";
import { isTrustOptionId } from "../../../lib/trust-types.ts";
import { evaluateTrustCached, forgetTrustVerdict, type TrustVerdict } from "../../../lib/trust-verdict-cache.ts";

export const dynamic = "force-dynamic";

/** POST /api/trust  body: { cwd, optionId } */
export async function POST(req: Request) {
  const requestId = getRequestId(req);
  try {
    const body = (await req.json()) as { cwd?: string; optionId?: string };
    if (!body.cwd || typeof body.cwd !== "string") {
      return jsonError(req, 400, "cwd is required");
    }
    if (!isTrustOptionId(body.optionId)) {
      return jsonError(req, 400, "optionId must be trust | trust-parent | trust-session | deny | deny-session");
    }
    const result = await getAgentHostClient().call("trust.apply", {
      cwd: body.cwd,
      optionId: body.optionId,
    });
    /* 用户刚点了信任/不信任：旧判定立刻作废，别拿缓存把那一下吞掉。 */
    forgetTrustVerdict(body.cwd);
    return NextResponse.json(result, { headers: { "x-request-id": requestId } });
  } catch (error) {
    return jsonAgentHostError(req, error, { route: "/api/trust", method: "POST" });
  }
}

/** GET /api/trust?cwd= — status for UI / debugging */
export async function GET(req: Request) {
  const requestId = getRequestId(req);
  try {
    const cwd = new URL(req.url).searchParams.get("cwd");
    if (!cwd) {
      return jsonError(req, 400, "cwd is required");
    }
    const client = getAgentHostClient();
    const gate = await evaluateTrustCached(
      (target: string) => client.call("trust.evaluate", { cwd: target }) as Promise<TrustVerdict>,
      cwd,
    );
    return NextResponse.json(gate, { headers: { "x-request-id": requestId } });
  } catch (error) {
    return jsonAgentHostError(req, error, { route: "/api/trust", method: "GET" });
  }
}
