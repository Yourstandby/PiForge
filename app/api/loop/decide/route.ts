import { NextResponse } from "../../../../lib/next-server-shim.ts";
import { getRequestId, jsonError } from "../../../../lib/api-error.ts";
import { validateRequestOrigin } from "../../../../lib/auth-policy.ts";
import { getAgentHostClient } from "../../../../lib/agent-host-client.ts";
import { jsonAgentHostError } from "../../../../lib/agent-host-http.ts";

export const dynamic = "force-dynamic";

/**
 * POST /api/loop/decide — { cwd, taskId, decision: "approve" | "reject", feedback? }
 *
 * 协作面板上的「批准 / 打回」走这条。UI 不直接改 .pi：Host 是计划的唯一写者，
 * 面板只发一个决定。reject 必须有 feedback —— 没有理由的打回等于让 worker 再猜一次。
 */
export async function POST(req: Request) {
  const requestId = getRequestId(req);
  const originError = validateRequestOrigin(req);
  if (originError) return jsonError(req, 403, originError);
  try {
    const body = (await req.json()) as {
      cwd?: string;
      taskId?: string;
      decision?: string;
      feedback?: string;
      sessionId?: string;
    };
    const cwd = body?.cwd?.trim();
    const taskId = body?.taskId?.trim();
    const decision = body?.decision;
    if (!cwd) return jsonError(req, 400, "cwd is required");
    if (!taskId) return jsonError(req, 400, "taskId is required");
    if (decision !== "approve" && decision !== "reject") {
      return jsonError(req, 400, "decision must be approve or reject");
    }
    const feedback = typeof body.feedback === "string" ? body.feedback.trim() : "";
    if (decision === "reject" && !feedback) {
      return jsonError(req, 400, "reject requires feedback");
    }
    const sessionId = body?.sessionId?.trim();
    const decided = await getAgentHostClient().call("loop.decide", {
      cwd,
      taskId,
      decision,
      ...(feedback ? { feedback } : {}),
      ...(sessionId ? { sessionId } : {}),
    });
    return NextResponse.json(decided, { headers: { "x-request-id": requestId } });
  } catch (error) {
    return jsonAgentHostError(req, error, { route: "/api/loop/decide", method: "POST" });
  }
}
