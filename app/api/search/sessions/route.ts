/**
 * POST /api/search/sessions —— 跨会话搜索历史对话。
 *
 * 真正干活的不是 TS：Host 把请求转给 MCP 侧件 `piforge-core` 的
 * `session_search`（Rust，逐行过滤 JSONL）。理由是这条路在 Node 里要么慢
 * （全量 parse 几十个 mb 的 JSONL），要么得再写一份会话格式解析——而侧件里
 * 已经有一份被测试钉住的实现。
 */
import { NextResponse } from "../../../../lib/next-server-shim.ts";
import { getAgentHostClient } from "../../../../lib/agent-host-client.ts";
import { errorMessage, getRequestId, jsonError, logApiError } from "../../../../lib/api-error.ts";
import { parseSessionSearchResult } from "../../../../lib/search-sessions.ts";

export const dynamic = "force-dynamic";

/** 跨会话搜索的上限：一次扫太多会话没有意义，也拖慢首屏。 */
const DEFAULT_MAX_RESULTS = 30;
const MAX_MAX_RESULTS = 200;
const DEFAULT_MAX_SESSIONS = 400;

const SERVER_ID = "piforge-core";

export async function POST(req: Request) {
  const requestId = getRequestId(req);
  try {
    const body = (await req.json().catch(() => ({}))) as {
      pattern?: unknown;
      role?: unknown;
      regex?: unknown;
      caseSensitive?: unknown;
      maxResults?: unknown;
      maxSessions?: unknown;
    };
    const pattern = typeof body.pattern === "string" ? body.pattern.trim() : "";
    if (!pattern) return jsonError(req, 400, "pattern is required");

    const maxResults =
      typeof body.maxResults === "number" && Number.isFinite(body.maxResults)
        ? Math.min(Math.max(1, Math.floor(body.maxResults)), MAX_MAX_RESULTS)
        : DEFAULT_MAX_RESULTS;

    const args: Record<string, unknown> = { pattern, maxResults };
    if (typeof body.role === "string" && body.role.trim()) args.role = body.role.trim();
    if (typeof body.regex === "boolean") args.regex = body.regex;
    if (typeof body.caseSensitive === "boolean") args.caseSensitive = body.caseSensitive;
    args.maxSessions =
      typeof body.maxSessions === "number" && Number.isFinite(body.maxSessions)
        ? Math.min(Math.max(1, Math.floor(body.maxSessions)), 5000)
        : DEFAULT_MAX_SESSIONS;

    const client = getAgentHostClient();
    const result = await client.call("mcp.callTool", {
      serverId: SERVER_ID,
      name: "session_search",
      arguments: args,
    });
    if (result.isError) return jsonError(req, 502, "session_search failed");

    // 信封解析单独成纯函数并测试：坏信封必须报错，空列表会被 UI 当成"没搜到"。
    const parsed = parseSessionSearchResult(result.content);
    if (!parsed.ok) return jsonError(req, 502, parsed.reason);
    return NextResponse.json(parsed.payload, { headers: { "x-request-id": requestId } });
  } catch (error) {
    logApiError({ route: "/api/search/sessions", method: "POST", requestId, error });
    return jsonError(req, 500, errorMessage(error));
  }
}
