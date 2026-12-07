import { NextResponse } from "../../../../lib/next-server-shim.ts";
import { existsSync } from "fs";
import { getAgentHostClient } from "../../../../lib/agent-host-client.ts";
import { jsonAgentHostError } from "../../../../lib/agent-host-http.ts";
import { jsonError } from "../../../../lib/api-error.ts";
import { validateAgentCwd } from "../../../../lib/path-policy.ts";

// POST /api/session/reserve  body: { cwd: string }
// 只要一个空会话的 sessionId，不派发 prompt：新标签页切到协作时先把手里的
// 「没有 id」变成「有 id」，黑板 / 事件流 / 派活就都能照常按会话走。
// 这里不走信任闸门 —— 真正会跑工具的是随后那条 prompt，它自己会再问一次。
export async function POST(req: Request) {
  try {
    const body = await req.json() as { cwd?: string };
    const cwd = body.cwd;
    if (!cwd || typeof cwd !== "string") {
      return jsonError(req, 400, "cwd is required");
    }
    if (!existsSync(cwd)) {
      return jsonError(req, 400, `Directory does not exist: ${cwd}`);
    }
    const cwdError = validateAgentCwd(cwd);
    if (cwdError) {
      return jsonError(req, 400, cwdError);
    }

    const result = await getAgentHostClient().call("session.reserve", { cwd }) as {
      sessionId?: string;
      sessionFile?: string | null;
    };
    if (!result?.sessionId) {
      return jsonError(req, 500, "host returned no session id");
    }
    return NextResponse.json({
      sessionId: result.sessionId,
      cwd,
      sessionFile: result.sessionFile ?? null,
    });
  } catch (error) {
    return jsonAgentHostError(req, error, { route: "/api/session/reserve", method: "POST" });
  }
}
