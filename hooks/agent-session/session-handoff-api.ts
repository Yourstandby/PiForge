/**
 * 前端侧的「换基座继续聊」。
 *
 * 与其它 session API 一样把 fetch 注入进来：这里容易错的是请求形状与错误处理，
 * 不值得为它起一个真 Host。
 */
import { ensureTrustThenFetch } from "../../lib/trust-fetch.ts";
import type { NeedsTrustPayload } from "../../lib/trust-types.ts";

export interface HandoffResult {
  sessionId: string;
  path: string;
  recordPath: string;
  runtime: "pi" | "rpi";
  turns: number;
  droppedTurns: number;
}

export interface HandoffOrigin {
  fromSessionId: string | null;
  /** 源会话大概率属于哪个基座（按 id 前缀推断，仅用于展示）。 */
  fromRuntime: "pi" | "rpi";
  toRuntime: "pi" | "rpi";
  turns: number;
  droppedTurns: number;
  at: string;
}

export interface HandoffDeps {
  fetchImpl?: typeof fetch;
  limitTurns?: number;
  /** 目标 rpi 需要起会话，项目要信任时先弹卡片。 */
  promptTrust?: (payload: NeedsTrustPayload) => Promise<string | null>;
}

/** 这场会话是不是转交来的；不是就返回 null（不抛错，标记不该影响会话）。 */
export async function fetchHandoffOrigin(
  sessionId: string,
  deps: { fetchImpl?: typeof fetch } = {},
): Promise<HandoffOrigin | null> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const response = await fetchImpl(
    "/api/sessions/" + encodeURIComponent(sessionId) + "/handoff",
  );
  if (!response.ok) return null;
  const payload = (await response.json()) as {
    record?: {
      fromSessionId?: unknown;
      toRuntime?: unknown;
      turns?: unknown;
      droppedTurns?: unknown;
      at?: unknown;
    } | null;
  };
  const record = payload.record;
  if (!record || typeof record.toRuntime !== "string") return null;
  const fromSessionId = typeof record.fromSessionId === "string" ? record.fromSessionId : null;
  return {
    fromSessionId,
    fromRuntime: fromSessionId?.startsWith("rpi-") ? "rpi" : "pi",
    toRuntime: record.toRuntime === "rpi" ? "rpi" : "pi",
    turns: typeof record.turns === "number" ? record.turns : 0,
    droppedTurns: typeof record.droppedTurns === "number" ? record.droppedTurns : 0,
    at: typeof record.at === "string" ? record.at : "",
  };
}

export async function requestHandoff(
  sessionId: string,
  options: { runtime: "pi" | "rpi"; cwd: string },
  deps: HandoffDeps = {},
): Promise<HandoffResult> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const url = "/api/sessions/" + encodeURIComponent(sessionId) + "/handoff";
  const init: RequestInit = {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      runtime: options.runtime,
      cwd: options.cwd,
      ...(deps.limitTurns ? { limitTurns: deps.limitTurns } : {}),
    }),
  };
  const response = deps.promptTrust
    ? await ensureTrustThenFetch(url, init, deps.promptTrust, fetchImpl)
    : await fetchImpl(url, init);
  if (!response.ok) {
    const payload = (await response.json().catch(() => ({}))) as { error?: unknown };
    const message = typeof payload.error === "string" && payload.error.trim() ? payload.error : "HTTP " + response.status;
    throw new Error(message);
  }
  return (await response.json()) as HandoffResult;
}
