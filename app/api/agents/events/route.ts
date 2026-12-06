import type { HostSubscription } from "../../../../contract/client.ts";
import { getAgentHostClient } from "../../../../lib/agent-host-client.ts";
import { jsonAgentHostError } from "../../../../lib/agent-host-http.ts";

export const dynamic = "force-dynamic";

/**
 * GET /api/agents/events — 活会话集合的推送流（agents 主题）。
 *
 * 面板需要知道"主 Agent 在不在跑"。以前是每个会话轮询 agent.state；Host 现在在
 * 会话 start/stop 时推一次集合，订阅时再补一份快照，于是前端零轮询、切栏不重连。
 */
export async function GET(req: Request) {
  const client = getAgentHostClient();

  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let subscription: HostSubscription | undefined;
  let offStatus: (() => void) | undefined;
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
  let closed = false;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (heartbeat) clearInterval(heartbeat);
    subscription?.close();
    offStatus?.();
    try {
      controllerRef?.close();
    } catch {
      /* already closed */
    }
    req.signal?.removeEventListener("abort", cleanup);
  };

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      controllerRef = controller;
      const encode = (data: unknown) => {
        if (closed) return;
        try {
          controller.enqueue(new TextEncoder().encode("data: " + JSON.stringify(data) + "\n\n"));
        } catch {
          cleanup();
        }
      };

      try {
        subscription = await client.subscribe("agents", (payload) => {
          encode({ type: "agents", sessions: payload.sessions });
        });
      } catch (error) {
        cleanup();
        return;
      }
      if (closed) {
        subscription.close();
        return;
      }

      offStatus = client.onStatusChange((status) => {
        if (status !== "ready") cleanup();
      });

      heartbeat = setInterval(() => {
        if (controller.desiredSize === null) {
          cleanup();
          return;
        }
        try {
          controller.enqueue(new TextEncoder().encode(":\n\n"));
        } catch {
          cleanup();
        }
      }, 30_000);

      req.signal?.addEventListener("abort", cleanup);
    },
    cancel() {
      cleanup();
    },
  });

  try {
    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      },
    });
  } catch (error) {
    return jsonAgentHostError(req, error, { route: "/api/agents/events", method: "GET" });
  }
}
