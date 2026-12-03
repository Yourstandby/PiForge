/**
 * GET /api/rpi/sessions/[id]/events —— rpi 会话的事件流（SSE）。
 *
 * v1 用**轮询**取 `rpi.events`（120ms）而不是 host 侧订阅：
 *   - rpi 事件本来就带单调 seq，续读就是 afterSeq，天生可重放；
 *   - 再引一套 subscription/slow-subscriber 机制只会多一份状态与一处漏清理。
 * 代价是空闲时每 120ms 一次本机 RPC —— 比它换来的简单性便宜。
 *
 * 帧格式与 /api/agent/[id]/events 对齐：`data: {"event":{…},"seq":n}`，
 * 前端可以把两个来源喂进同一个 reducer。
 */
import { getAgentHostClient } from "../../../../../../lib/agent-host-client.ts";
import { errorMessage, getRequestId, jsonError, logApiError } from "../../../../../../lib/api-error.ts";

export const dynamic = "force-dynamic";

const POLL_INTERVAL_MS = 120;
const HEARTBEAT_INTERVAL_MS = 25_000;

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const requestId = getRequestId(req);
  const client = getAgentHostClient();

  const encoder = new TextEncoder();
  let closed = false;
  let afterSeq = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastWrite = Date.now();

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const write = (chunk: string): void => {
        if (closed) return;
        controller.enqueue(encoder.encode(chunk));
        lastWrite = Date.now();
      };

      const pump = async (): Promise<void> => {
        if (closed) return;
        try {
          // signal：流被取消时这条轮询立刻结束，不留一个没人读的 pending。
          const page = await client.call(
            "rpi.events",
            { sessionId: id, afterSeq },
            { signal: req.signal },
          );
          afterSeq = page.seq;
          if (page.lagged) {
            write(`event: lagged\ndata: ${JSON.stringify({ seq: afterSeq })}\n\n`);
          }
          for (const entry of page.events) {
            write(`data: ${JSON.stringify({ event: entry.event, seq: entry.seq })}\n\n`);
          }
          if (Date.now() - lastWrite >= HEARTBEAT_INTERVAL_MS) {
            write(": keep-alive\n\n");
          }
        } catch (error) {
          if (!closed) {
            write(`event: error\ndata: ${JSON.stringify({ message: errorMessage(error) })}\n\n`);
            closed = true;
            controller.close();
            return;
          }
        }
        timer = setTimeout(() => void pump(), POLL_INTERVAL_MS);
      };

      void pump();

      req.signal.addEventListener("abort", () => {
        closed = true;
        if (timer) clearTimeout(timer);
        try {
          controller.close();
        } catch {
          // 已经关过了。
        }
      });
    },
    cancel() {
      closed = true;
      if (timer) clearTimeout(timer);
    },
  });

  try {
    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-request-id": requestId,
      },
    });
  } catch (error) {
    logApiError({ route: "/api/rpi/sessions/[id]/events", method: "GET", requestId, error });
    return jsonError(req, 500, errorMessage(error));
  }
}
