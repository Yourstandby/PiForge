import { NextResponse } from "../../../../lib/next-server-shim.ts";
import { errorMessage, getRequestId, jsonError, logApiError } from "../../../../lib/api-error.ts";
import { validateRequestOrigin } from "../../../../lib/auth-policy.ts";
import {
  mergedSeatTable,
  readSeatConfig,
  seatConfigPath,
  writeSeatConfig,
} from "../../../../agent-host/seat-registry.ts";

export const dynamic = "force-dynamic";

const ROUTE = "/api/collab/seat-config";

/**
 * 席位工卡（<cwd>/.pi/collab/seat-config.json）的读写口。
 *
 * 为什么单独一条路由：面板是客户端组件，不能直接读盘；而工卡必须能"随时改"——
 * 改完下一次派活就带着新能力上场，不用重编代码。
 *
 * 返回的 seats 是**合并后**的完整工卡（出厂默认 ← 项目覆盖），面板照它渲染，
 * 不需要自己再合一遍。
 */
export async function GET(req: Request) {
  const requestId = getRequestId(req);
  try {
    const cwd = new URL(req.url).searchParams.get("cwd")?.trim() ?? "";
    if (!cwd) return jsonError(req, 400, "cwd required");
    const { warning } = readSeatConfig(cwd);
    return NextResponse.json(
      { seats: mergedSeatTable(cwd), path: seatConfigPath(cwd), ...(warning ? { warning } : {}) },
      { headers: { "x-request-id": requestId } },
    );
  } catch (error) {
    logApiError({ route: ROUTE, method: "GET", requestId, error });
    return jsonError(req, 500, errorMessage(error));
  }
}

/**
 * PUT /api/collab/seat-config — { cwd, seats: { coder: { skills, mcp, model } } }
 *
 * 只认 skills / mcp / model（见 agent-host/seat-registry.ts 的 sanitizeSeatConfig）：
 * 身份字段（id/name/role）不可改，否则 seat:coder 与卡片上的 Coder 会指向两个东西。
 * 越界字段不报错，只在 warning 里点名 —— 人改配置时最不需要的就是一条 400。
 */
export async function PUT(req: Request) {
  const requestId = getRequestId(req);
  const originError = validateRequestOrigin(req);
  if (originError) return jsonError(req, 403, originError);
  try {
    const body = (await req.json()) as { cwd?: unknown; seats?: unknown };
    const cwd = typeof body?.cwd === "string" ? body.cwd.trim() : "";
    if (!cwd) return jsonError(req, 400, "cwd required");
    const { warning } = writeSeatConfig(cwd, body?.seats ?? body);
    return NextResponse.json(
      { seats: mergedSeatTable(cwd), path: seatConfigPath(cwd), ...(warning ? { warning } : {}) },
      { headers: { "x-request-id": requestId } },
    );
  } catch (error) {
    logApiError({ route: ROUTE, method: "PUT", requestId, error });
    return jsonError(req, 500, errorMessage(error));
  }
}
