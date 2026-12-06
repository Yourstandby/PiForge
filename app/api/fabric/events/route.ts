import type { HostSubscription } from "../../../../contract/client.ts";
import { getAgentHostClient } from "../../../../lib/agent-host-client.ts";

export const dynamic = "force-dynamic";

/**
 * GET /api/fabric/events — SSE：跨机台账变了就通知面板重拉。
 *
 * 只带时间戳，不带任务内容：视图模型（分组、时长、报告解析）仍然只在
 * /api/fabric 里算一次，避免「事件通道和快照通道各说一套」。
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
          controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(data)}\n\n`));
        } catch {
          cleanup();
        }
      };

      try {
        subscription = await client.subscribe("fabric", (payload) => {
          encode(payload);
        });
      } catch {
        // 订不上就结束这条流：面板还有 15 秒兜底轮询，不需要第二个失败面。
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

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });
}
