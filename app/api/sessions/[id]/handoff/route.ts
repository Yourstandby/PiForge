/**
 * POST /api/sessions/[id]/handoff —— 换基座继续聊（断点转交）。
 *
 * 只做三件事：定位源会话文件 → 让 Host 生成目标基座的开场文件与记录 → 目标为
 * rpi 时顺手把会话建出来（客户端拿到 sessionId 直接开标签即可）。
 *
 * 旧会话文件只读；不会写回、不做双向格式转换（见 lib/session-handoff.ts 的注释）。
 */
import { NextResponse } from "../../../../../lib/next-server-shim.ts";
import { getAgentHostClient } from "../../../../../lib/agent-host-client.ts";
import { errorMessage, getRequestId, jsonError, logApiError } from "../../../../../lib/api-error.ts";
import { resolveSessionPath } from "../../../../../lib/session-reader.ts";
import { getRpiSessionIndex, readRpiSessionInfoCached } from "../../../../../lib/rpi-session-index.ts";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { RPI_CREATE_CALL_TIMEOUT_MS } from "../../../../../contract/rpi-deadlines.ts";
import { readHandoffRecord } from "../../../../../agent-host/session-handoff.ts";

export const dynamic = "force-dynamic";

/** 源会话文件：rpi 的先在 rpi 索引里按 id 找，否则走 pi 的解析。 */
async function resolveSourcePath(sessionId: string): Promise<string | null> {
  const rpiFiles = await getRpiSessionIndex(join(getAgentDir(), "rpi-sessions")).catch(() => []);
  for (const ref of rpiFiles) {
    const info = await readRpiSessionInfoCached(ref).catch(() => null);
    if (info?.id === sessionId) return ref.path;
  }
  return resolveSessionPath(sessionId).catch(() => null);
}

/** GET：这场会话是不是转交来的（界面据此显示标记）。 */
export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const requestId = getRequestId(req);
  try {
    const record = readHandoffRecord(getAgentDir(), id);
    return NextResponse.json({ record }, { headers: { "x-request-id": requestId } });
  } catch (error) {
    logApiError({ route: "/api/sessions/[id]/handoff", method: "GET", requestId, error });
    return jsonError(req, 500, errorMessage(error));
  }
}

export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const requestId = getRequestId(req);
  try {
    const body = (await req.json().catch(() => ({}))) as {
      runtime?: unknown;
      cwd?: unknown;
      limitTurns?: unknown;
    };
    const runtime = body.runtime === "rpi" ? "rpi" : body.runtime === "pi" ? "pi" : null;
    if (!runtime) return jsonError(req, 400, "runtime must be pi or rpi");

    const sourcePath = await resolveSourcePath(id);
    if (!sourcePath) return jsonError(req, 404, "找不到这场会话的文件，无法转交");
    const cwd = typeof body.cwd === "string" && body.cwd.trim() ? body.cwd : process.cwd();

    const client = getAgentHostClient();
    const handoff = (await client.call(
      "session.handoff",
      {
        cwd,
        sourcePath,
        runtime,
        sourceSessionId: id,
        ...(typeof body.limitTurns === "number" ? { limitTurns: body.limitTurns } : {}),
      },
      { signal: req.signal },
    )) as {
      sessionId: string;
      path: string;
      recordPath: string;
      runtime: "pi" | "rpi";
      turns: number;
      droppedTurns: number;
    };

    // 目标 rpi：把会话直接建出来（resumePath 让 rpi 导入这份 v3 开场文件）。
    if (handoff.runtime === "rpi") {
      await client.call(
        "rpi.create",
        { cwd, sessionId: handoff.sessionId, resumePath: handoff.path },
        { timeoutMs: RPI_CREATE_CALL_TIMEOUT_MS, signal: req.signal },
      );
    }

    return NextResponse.json(handoff, { headers: { "x-request-id": requestId } });
  } catch (error) {
    logApiError({ route: "/api/sessions/[id]/handoff", method: "POST", requestId, error });
    return jsonError(req, 500, errorMessage(error));
  }
}
