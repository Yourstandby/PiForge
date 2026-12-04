/**
 * 浏览器侧 rpi 会话 API：建会话、发 prompt、打断、订阅事件流。
 *
 * 与 pi 的路由完全分开（`/api/rpi/sessions/*`），但事件帧形状对齐
 * （`data: {"event":{…},"seq":n}`），所以上层的 reducer 不用分叉。
 *
 * fetch / EventSource 都可注入：这些函数的错都在"帧怎么解析、句柄怎么收"，
 * 不该为了测它们去起一个真 Host。
 */

import { ensureTrustThenFetch } from "../../lib/trust-fetch.ts";
import type { NeedsTrustPayload } from "../../lib/trust-types.ts";

export interface RpiSessionHandle {
  sessionId: string;
  piBaseline: string | null;
  /** 会话落盘文件；重新打开时 Host 靠它接回同一场对话。 */
  path: string | null;
  /** 会话当前模型（上游 get_state）；不知道时为 null。 */
  model: { provider: string | null; modelId: string } | null;
}

export interface RpiApiDeps {
  fetchImpl?: typeof fetch;
  /** 调用方放弃时传进来，别让请求挂在没有消费者的路径上。 */
  signal?: AbortSignal;
  /**
   * 需要信任项目时的弹框入口。建会话是**冷启动**：宿主那边还没有活进程，
   * 闸门会返回 409 —— 不传它用户就只会看到一句 HTTP 409。
   */
  promptTrust?: (payload: NeedsTrustPayload) => Promise<string | null>;
}

async function readError(response: Response): Promise<string> {
  try {
    const payload = (await response.json()) as { error?: unknown };
    if (typeof payload.error === "string" && payload.error.trim()) return payload.error;
  } catch {
    // 非 JSON 响应：退回状态码。
  }
  return `HTTP ${response.status}`;
}

/** 幂等：同一个 sessionId 再来一次，Host 会返回既有会话。 */
export async function ensureRpiSession(
  options: { cwd: string; sessionId?: string | null; resumePath?: string | null },
  deps: RpiApiDeps = {},
): Promise<RpiSessionHandle> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const url = "/api/rpi/sessions";
  const init: RequestInit = {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      cwd: options.cwd,
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      // 已有会话文件（pi 的 jsonl 也算）：让 rpi 接着这份历史聊。
      ...(options.resumePath ? { resumePath: options.resumePath } : {}),
    }),
  };
  const response = deps.promptTrust
    ? await ensureTrustThenFetch(url, init, deps.promptTrust, fetchImpl)
    : await fetchImpl(url, init);
  if (!response.ok) throw new Error(await readError(response));
  const payload = (await response.json()) as {
    sessionId?: unknown;
    piBaseline?: unknown;
    path?: unknown;
    model?: { provider?: unknown; modelId?: unknown } | null;
  };
  if (typeof payload.sessionId !== "string" || !payload.sessionId) {
    throw new Error("Host 没有返回 rpi 会话 id");
  }
  const rawModel = payload.model ?? null;
  const model =
    rawModel && typeof rawModel.modelId === "string" && rawModel.modelId.trim()
      ? {
          provider: typeof rawModel.provider === "string" ? rawModel.provider : null,
          modelId: rawModel.modelId,
        }
      : null;
  return {
    sessionId: payload.sessionId,
    piBaseline: typeof payload.piBaseline === "string" ? payload.piBaseline : null,
    path: typeof payload.path === "string" && payload.path ? payload.path : null,
    model,
  };
}

/** 切这一场 rpi 会话的模型（上游 set_model：立刻生效，不重启进程）。 */
export async function setRpiSessionModel(
  sessionId: string,
  provider: string | null,
  modelId: string,
  deps: RpiApiDeps = {},
): Promise<{ provider: string | null; modelId: string }> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const response = await fetchImpl(
    `/api/rpi/sessions/${encodeURIComponent(sessionId)}/model`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(provider ? { provider, modelId } : { modelId }),
      signal: deps.signal,
    },
  );
  if (!response.ok) throw new Error(await readError(response));
  const payload = (await response.json()) as { provider?: unknown; modelId?: unknown };
  return {
    provider: typeof payload.provider === "string" ? payload.provider : (provider ?? null),
    modelId: typeof payload.modelId === "string" ? payload.modelId : modelId,
  };
}

export async function sendRpiPrompt(
  sessionId: string,
  text: string,
  deps: RpiApiDeps = {},
): Promise<void> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const response = await fetchImpl(`/api/rpi/sessions/${encodeURIComponent(sessionId)}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text }),
  });
  if (!response.ok) throw new Error(await readError(response));
}

/** 已提交的消息：重新打开会话时补历史（rpi 只有落盘 + get_messages，没有 pi 的 session 文件读取）。 */
export async function fetchRpiMessages(
  sessionId: string,
  options: { limit?: number } = {},
  deps: RpiApiDeps = {},
): Promise<unknown> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const query = options.limit ? `?limit=${options.limit}` : "";
  const response = await fetchImpl(
    `/api/rpi/sessions/${encodeURIComponent(sessionId)}/messages${query}`,
    { signal: deps.signal },
  );
  if (!response.ok) throw new Error(await readError(response));
  return response.json();
}

export async function abortRpiSession(sessionId: string, deps: RpiApiDeps = {}): Promise<void> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const response = await fetchImpl(`/api/rpi/sessions/${encodeURIComponent(sessionId)}`, {
    method: "POST",
  });
  if (!response.ok) throw new Error(await readError(response));
}

export async function closeRpiSession(sessionId: string, deps: RpiApiDeps = {}): Promise<void> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const response = await fetchImpl(`/api/rpi/sessions/${encodeURIComponent(sessionId)}`, {
    method: "DELETE",
  });
  if (!response.ok) throw new Error(await readError(response));
}

export interface RpiEventStreamHandle {
  close(): void;
  /** 已交付的最后一条 seq，用于重连续读。 */
  readonly lastSeq: number;
}

export interface RpiEventStreamDeps {
  /** 测试注入点；默认用全局 EventSource。 */
  EventSourceImpl?: typeof EventSource;
  onError?: (error: string) => void;
}

/**
 * 订阅 rpi 会话事件流。
 *
 * 服务端会推三种东西：普通消息帧（`data:{event,seq}`）、`lagged` 命名事件
 * （有事件被缓冲挤掉了）与 `error` 命名事件（SSE 泵挂了）。后两种不是消息，
 * 不能交给 reducer 当成模型输出，统一走 `onError`。
 */
export function openRpiEventStream(
  sessionId: string,
  onEvent: (event: Record<string, unknown>, seq: number) => void,
  deps: RpiEventStreamDeps = {},
): RpiEventStreamHandle {
  const Impl = deps.EventSourceImpl ?? EventSource;
  const url = `/api/rpi/sessions/${encodeURIComponent(sessionId)}/events`;
  const source = new Impl(url);
  let lastSeq = 0;

  source.addEventListener("message", (message) => {
    const raw = (message as MessageEvent).data;
    if (typeof raw !== "string" || !raw.trim()) return;
    let payload: { event?: unknown; seq?: unknown };
    try {
      payload = JSON.parse(raw) as { event?: unknown; seq?: unknown };
    } catch {
      return;
    }
    const event = payload.event;
    if (!event || typeof event !== "object" || Array.isArray(event)) return;
    const seq = typeof payload.seq === "number" ? payload.seq : lastSeq + 1;
    lastSeq = seq;
    onEvent(event as Record<string, unknown>, seq);
  });

  source.addEventListener("lagged", (message) => {
    deps.onError?.("rpi 事件积压：部分输出已丢失");
    const raw = (message as MessageEvent).data;
    try {
      const payload = JSON.parse(String(raw)) as { seq?: unknown };
      if (typeof payload.seq === "number") lastSeq = payload.seq;
    } catch {
      // lagged 的 payload 读不出来不影响后续续读。
    }
  });

  source.addEventListener("error", (message) => {
    const raw = (message as MessageEvent).data;
    if (typeof raw === "string" && raw) {
      try {
        const payload = JSON.parse(raw) as { message?: unknown };
        deps.onError?.(typeof payload.message === "string" ? payload.message : "rpi 事件流中断");
        return;
      } catch {
        // 落到下面的通用文案。
      }
    }
    // 命名 event:error 与 EventSource 自身的连接错误(bubbles) 共用这个监听：
    // 连接错误没有 data，交给浏览器自动重连，不当作会话失败。
  });

  return {
    close: () => source.close(),
    get lastSeq() {
      return lastSeq;
    },
  };
}
