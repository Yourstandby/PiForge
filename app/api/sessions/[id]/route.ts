import { NextResponse } from "../../../../lib/next-server-shim.ts";
import { buildBranchTree } from "../../../../lib/branch-tree.ts";
import { stat } from "fs/promises";
import type { Result } from "../../../../contract/methods.ts";
import {
  resolveSessionPath,
  invalidateSessionIndex,
  invalidateSessionPathCache,
  buildSessionContext,
  getSessionEntriesAsync,
  getSessionEntriesTailAsync,
  getLeafId,
  getSessionName,
  snapWindowStartToUser,
} from "../../../../lib/session-reader.ts";
import { lastEntryIdOf, storedSessionLeaf } from "../../../../lib/session-leaf-store.ts";
import { getAgentHostClient } from "../../../../lib/agent-host-client.ts";
import { jsonAgentHostError } from "../../../../lib/agent-host-http.ts";
import { errorMessage, getRequestId, jsonError, logApiError } from "../../../../lib/api-error.ts";

/**
 * Read a session's entries, tolerating a not-yet-flushed file for live
 * sessions. The active AgentSession lives in the Agent Host; `live` comes from
 * `sessions.state`.
 */
async function readEntriesTolerant(
  filePath: string,
  live: boolean,
): Promise<Awaited<ReturnType<typeof getSessionEntriesAsync>>> {
  try {
    return await getSessionEntriesAsync(filePath);
  } catch (error) {
    const missing = (error as { code?: string }).code === "ENOENT";
    if (!missing || !live) throw error;
    return [];
  }
}

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const requestId = getRequestId(req);
  const tStart = performance.now();
  try {
    const filePath = await resolveSessionPath(id);
    if (!filePath) {
      return jsonError(req, 404, "Session not found");
    }

    const searchParams = new URL(req.url).searchParams;
    // ?light=1：首屏只要尾部窗口（读文件尾几 MB，成本与总大小无关），
    // 分支树留空，客户端随后用全量请求补齐（见 use-session-loader）。
    const light = searchParams.get("light") === "1";

    /**
     * 首屏（light）不问 Host。
     *
     * sessions.state 是一次 Host RPC：Host 进程没起时，这条"要不要读磁盘"的
     * 小问题会把打开对话卡在整个 Host 启动上 —— 而运行态本来就有 agents 推送
     * 那条流，首屏不需要同步问。
     */
    let hostState: Result<"sessions.state"> = { running: false };
    if (!light || searchParams.has("includeState")) {
      try {
        hostState = await getAgentHostClient().call("sessions.state", { sessionId: id });
      } catch {
        // Host down: history is still readable from disk.
      }
    }
    const tailPage = light
      ? await getSessionEntriesTailAsync(filePath, { maxEntries: 220, alignToUser: true })
          .catch(async (error) => {
            const missing = (error as { code?: string }).code === "ENOENT";
            if (!missing || !hostState.running) throw error;
            return { entries: [], truncated: false };
          })
      : null;
    const entries = tailPage ? tailPage.entries : await readEntriesTolerant(filePath, hostState.running);
    const tree = light ? [] : buildBranchTree(entries as unknown as Array<Record<string, unknown>>);
    // 撤回/切分支后没追加过新 entry 时，以持久化的 leaf 为准。
    const storedLeaf = storedSessionLeaf(id, lastEntryIdOf(entries));
    const leafId = storedLeaf ? storedLeaf.leafId : getLeafId(entries);
    const fullContext = buildSessionContext(entries, leafId);
    // ?tail=N：分页首屏只返回最近 N 条消息；不传则全量（向后兼容）。
    // 配套上滚加载：/api/sessions/[id]/context?before=<entryId>。
    const tailParam = Number.parseInt(new URL(req.url).searchParams.get("tail") ?? "", 10);
    // ?light=1 默认只给尾部 220 条消息；显式 tail 仍优先（向后兼容）。
    const tail = Number.isFinite(tailParam) && tailParam > 0 ? Math.min(tailParam, 1000) : light ? 220 : 0;
    const totalMessages = fullContext.messages.length;
    const cut = snapWindowStartToUser(
      fullContext.messages,
      tail > 0 && totalMessages > tail ? totalMessages - tail : 0,
    );
    const context = cut > 0
      ? {
          ...fullContext,
          messages: fullContext.messages.slice(cut),
          entryIds: fullContext.entryIds.slice(cut),
        }
      : fullContext;
    const hasMore = Boolean(tailPage?.truncated) || cut > 0;
    const prevCursor = hasMore ? context.entryIds[0] ?? null : null;
    const diskHeader = entries.length > 0 && (entries[0] as unknown as { type: string }).type === "session"
      ? entries[0] as unknown as { id: string; cwd?: string; timestamp: string }
      : null;
    // A brand-new session is registered in the host before pi flushes the
    // first entry — report what the live session knows instead of 500-ing the
    // renderer that is about to show an extension dialog.
    const header = diskHeader ?? hostState.liveHeader ?? null;
    let modified = header?.timestamp ?? new Date().toISOString();
    try {
      const fileStat = await stat(filePath);
      modified = fileStat.mtime.toISOString();
    } catch { /* use header timestamp */ }
    // 父会话 id 只用于左侧会话树（数据来自 /api/sessions 列表）。单会话加载
    // 不需要，也不再为它跑一次全目录扫描（那会 stat 并读每个
    // 会话文件，是打开历史会话 2-3s 的主要固定开销）。
    const info = header ? {
      path: filePath,
      id: header.id,
      cwd: header.cwd ?? "",
      name: getSessionName(entries),
      created: header.timestamp,
      modified,
      // 对话次数 = 用户消息条数（与侧栏列表口径一致）
      messageCount: context.messages.filter((m) => m.role === "user").length,
      firstMessage: context.messages.find((m) => m.role === "user")
        ? (() => {
            const msg = context.messages.find((m) => m.role === "user")!;
            const c = (msg as { content: unknown }).content;
            return typeof c === "string" ? c : (Array.isArray(c) ? (c.find((b: { type: string }) => b.type === "text") as { text: string } | undefined)?.text ?? "" : "") || "(no messages)";
          })()
        : "(no messages)",
    } : null;

    const url = new URL(req.url);
    const agentState = url.searchParams.has("includeState")
      ? hostState.running
        ? { running: true, state: hostState.state }
        : { running: false }
      : undefined;

    // 体积/耗时探测：用来判断“大会话分页”是否值得做。单条日志开销可忽略，
    // 日志出现在 Next 服务端控制台 / Electron 主进程输出。
    const body = JSON.stringify({
      sessionId: id,
      filePath,
      info,
      tree,
      leafId,
      context,
      hasMore,
      prevCursor,
      ...(light ? { light: true } : {}),
      ...(agentState !== undefined ? { agentState } : {}),
    });
    const elapsedMs = Math.round(performance.now() - tStart);
    const bodyKb = Math.round(body.length / 1024);
    console.info(
      `[session-load] ${id} entries=${entries.length} msgs=${context.messages.length} tree=${tree.length} body=${bodyKb}KB elapsed=${elapsedMs}ms`,
    );
    return new NextResponse(body, {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  } catch (error) {
    logApiError({ route: "/api/sessions/[id]", method: "GET", requestId, error, params: { id } });
    return jsonError(req, 500, errorMessage(error));
  }
}

// PATCH /api/sessions/[id]  body: { name: string }
export async function PATCH(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  try {
    const { name } = await req.json() as { name?: string };
    if (typeof name !== "string") {
      return jsonError(req, 400, "name is required");
    }
    const filePath = await resolveSessionPath(id);
    if (!filePath) {
      return jsonError(req, 404, "Session not found");
    }
    await getAgentHostClient().call("sessions.rename", { sessionId: id, filePath, name });
    invalidateSessionIndex();
    return NextResponse.json({ ok: true });
  } catch (error) {
    return jsonAgentHostError(req, error, { route: "/api/sessions/[id]", method: "PATCH" });
  }
}

// DELETE /api/sessions/[id]
export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  try {
    const filePath = await resolveSessionPath(id);
    if (!filePath) {
      return jsonError(req, 404, "Session not found");
    }
    await getAgentHostClient().call("sessions.delete", { sessionId: id, filePath });
    invalidateSessionPathCache(id);
    invalidateSessionIndex();
    return NextResponse.json({ ok: true });
  } catch (error) {
    return jsonAgentHostError(req, error, { route: "/api/sessions/[id]", method: "DELETE" });
  }
}
