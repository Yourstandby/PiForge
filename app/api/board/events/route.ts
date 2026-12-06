import { watch, type FSWatcher } from "node:fs";
import { dirname } from "node:path";
import { getAgentHostClient } from "../../../../lib/agent-host-client.ts";
import { jsonAgentHostError } from "../../../../lib/agent-host-http.ts";
import { getAgentDir } from "../../../../agent-host/agent-dir.ts";
import { collabBoardPath } from "../../../../agent-host/collab-board.ts";

export const dynamic = "force-dynamic";

/**
 * GET /api/board/events?sessionId=… — 黑板的推送通道。
 *
 * 黑板是只追加日志；面板原来每 3s 轮询一次，新记录要等最多 3s 才看见。这里改成
 * fs.watch 盯住那块板子的文件：Host 一写，diff 在几十毫秒内推给面板。
 *
 * 首帧仍由 GET /api/board（面板探活/缓存续拉）负责；这条流只推增量。
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const sessionId = url.searchParams.get("sessionId")?.trim() ?? "";
  if (!sessionId) return new Response("sessionId is required", { status: 400 });

  const client = getAgentHostClient();
  const file = collabBoardPath(getAgentDir(), sessionId);

  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let watcher: FSWatcher | null = null;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let debounce: ReturnType<typeof setTimeout> | undefined;
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
  let closed = false;
  let head = 0;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (heartbeat) clearInterval(heartbeat);
    if (retry) clearTimeout(retry);
    if (debounce) clearTimeout(debounce);
    watcher?.close();
    watcher = null;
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

      const pull = async () => {
        try {
          const page = await client.call("board.read", {
            sessionId,
            ...(head > 0 ? { since: head } : { limit: 100 }),
          });
          const entries = page.entries ?? [];
          if (typeof page.head === "number") head = page.head;
          if (entries.length > 0) encode({ type: "board", head, entries });
        } catch {
          /* 一次读失败不关流：下一拍文件再动会重试 */
        }
      };

      await pull();

      const arm = () => {
        try {
          watcher = watch(file, { persistent: false }, () => {
            if (debounce) clearTimeout(debounce);
            debounce = setTimeout(() => {
              debounce = undefined;
              void pull();
            }, 40);
          });
        } catch {
          /* 文件/目录还不存在（黑板还没建）：半秒后重试，别把流关了 */
          retry = setTimeout(arm, 500);
        }
      };
      arm();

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
    return jsonAgentHostError(req, error, { route: "/api/board/events", method: "GET" });
  }
}
