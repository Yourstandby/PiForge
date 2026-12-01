import { NextResponse } from "../../../lib/next-server-shim.ts";
import { jsonError } from "../../../lib/api-error.ts";
import { authorizeHostPath, hostFileAccessError } from "../../../lib/host-files.ts";
import { listBgTasks, readBgTaskLogTail } from "../../../lib/bg-tasks.ts";

export const dynamic = "force-dynamic";

/** GET /api/bg-tasks?cwd=... → 任务列表；带 id 时返回该任务日志尾部。 */
export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const cwd = searchParams.get("cwd");
  if (!cwd) return jsonError(req, 400, "Missing cwd");
  try {
    await authorizeHostPath(cwd, "list", cwd);
  } catch (error) {
    return hostFileAccessError(req, error, "/api/bg-tasks", "GET");
  }

  const id = searchParams.get("id");
  if (id) {
    const requested = Number(searchParams.get("tail") ?? "40");
    const tail = readBgTaskLogTail(cwd, id, Number.isFinite(requested) ? requested : 40);
    if (!tail) return jsonError(req, 404, "No such background task log");
    return NextResponse.json({ tail });
  }

  return NextResponse.json({ tasks: listBgTasks(cwd) });
}
