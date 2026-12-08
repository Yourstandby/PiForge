import { NextResponse } from "../../../../lib/next-server-shim.ts";
import { rm } from "node:fs/promises";
import {
  archiveSessionFiles,
  listProjectSessions,
  pruneTrash,
  TRASH_RETENTION_MS,
} from "../../../../lib/session-project-store.ts";
import { invalidateSessionIndex, invalidateSessionPathCache } from "../../../../lib/session-reader.ts";
import { getAgentHostClient } from "../../../../lib/agent-host-client.ts";
import { errorMessage, getRequestId, jsonError, logApiError } from "../../../../lib/api-error.ts";

/**
 * POST /api/sessions/project
 * body: { cwd: string, mode: "count" | "archive" | "purge" }
 *
 * 项目级会话操作。`count` 只统计不删，用来在确认框里显示真实条数——
 * 客户端那份列表只加载首页 + 每项目最新一条，用它算数字会删不干净。
 *
 * 删除走 Agent Host 的 `sessions.delete`（能顺带关掉 live 会话、修好子会话的
 * 父子关系）；host 不可用时退回裸删文件，不让整批因为一条失败全部停摆。
 * 归档是"先复制再删"：先落一份到 `<agentDir>/trash/<时间戳>/` 再删原文件，
 * 所以归档本身也是可回滚的。
 */
export async function POST(req: Request) {
  const requestId = getRequestId(req);
  try {
    const body = (await req.json().catch(() => null)) as { cwd?: unknown; mode?: unknown } | null;
    const cwd = typeof body?.cwd === "string" ? body.cwd.trim() : "";
    const mode = body?.mode;
    if (!cwd) return jsonError(req, 400, "cwd is required");
    if (mode !== "count" && mode !== "archive" && mode !== "purge") {
      return jsonError(req, 400, "mode must be count | archive | purge");
    }

    const files = await listProjectSessions(cwd);
    if (mode === "count") {
      return NextResponse.json({ count: files.length, ids: files.map((file) => file.id) });
    }

    const archivedDir = mode === "archive" ? await archiveSessionFiles(files) : null;
    const deleted: string[] = [];
    const failed: string[] = [];
    for (const file of files) {
      try {
        await getAgentHostClient().call("sessions.delete", { sessionId: file.id, filePath: file.path });
      } catch {
        try {
          await rm(file.path, { force: true });
        } catch {
          failed.push(file.id);
          continue;
        }
      }
      invalidateSessionPathCache(file.id);
      deleted.push(file.id);
    }
    invalidateSessionIndex();
    // 归档顺手催一次保留期清理：不需要额外的定时器，也不怕应用长期不重启。
    if (mode === "archive") void pruneTrash(TRASH_RETENTION_MS).catch(() => {});

    return NextResponse.json({ count: files.length, deleted, failed, archivedDir });
  } catch (error) {
    logApiError({ route: "/api/sessions/project", method: "POST", requestId, error });
    return jsonError(req, 500, errorMessage(error));
  }
}
