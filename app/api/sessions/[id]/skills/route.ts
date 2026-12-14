import { NextResponse } from "../../../../../lib/next-server-shim.ts";
import { getSessionEntriesAsync, resolveSessionPath } from "../../../../../lib/session-reader.ts";
import { loadedSkillNames, skillNamesFromSection } from "../../../../../lib/active-skills.ts";
import { errorMessage, getRequestId, jsonError, logApiError } from "../../../../../lib/api-error.ts";

export const dynamic = "force-dynamic";

/**
 * GET /api/sessions/[id]/skills — 本会话真正加载了哪些技能。
 *
 * 读的是会话里存下来的 system prompt 段落（pi 把加载的技能以技能名为 section key 注入），
 * 只读，不碰 Host。system 消息在会话开头，所以这里取全量而不是尾部窗口。
 */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const requestId = getRequestId(req);
  const { id } = await params;
  try {
    const filePath = await resolveSessionPath(id);
    if (!filePath) return jsonError(req, 404, "Session not found");
    const entries = await getSessionEntriesAsync(filePath);
    /* 一次会话里会有多条 system 快照（子请求 / 压缩后各存一份），加载的技能不一定每条都带，
       所以取并集，而不是只看最后一条。 */
    const loaded = new Set<string>();
    for (const entry of entries) {
      const message = (entry as { message?: { role?: string; sections?: Record<string, unknown> } }).message;
      if (message?.role !== "system" || !message.sections) continue;
      for (const name of loadedSkillNames(message.sections, skillNamesFromSection(message.sections.skills))) {
        loaded.add(name);
      }
    }
    return NextResponse.json({ loaded: [...loaded].sort((a, b) => a.localeCompare(b)) });
  } catch (error) {
    logApiError({ route: "/api/sessions/[id]/skills", method: "GET", requestId, error, params: { id } });
    return jsonError(req, 500, errorMessage(error));
  }
}
