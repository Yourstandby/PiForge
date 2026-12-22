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
          /* activity 必须原样转发：主 Agent 的工具行、思考与用量（计费条）全在它里面。
             以前这里只透传 sessions，于是 Host 就算把 activity 算好了，
             浏览器侧也永远拿不到，计费面板一路空白。 */
          encode({
            type: "agents",
            sessions: payload.sessions,
            ...(payload.activity ? { activity: payload.activity } : {}),
            ...(payload.usage ? { usage: payload.usage } : {}),
            ...(payload.pools ? { pools: payload.pools } : {}),
          });
        });
      } catch (error) {
        /* 以前这里静默 cleanup：订阅被 Host 拒掉（例如主题不在白名单）时，
           客户端只看到一条 200 的空流 + 每 5s 一次重连，日志里一个字都没有，
           排查成本全落在人身上。 */
        console.error("[agents/events] 订阅 agents 主题失败：", error);
        cleanup();
        return;
      }
      if (closed) {
        subscription.close();
        return;
      }
      /**
       * 订阅成功后先补一帧。
       *
       * Host 只在订阅时回一个 subscriptionId，快照要等下一次广播；而在**任何会话
       * 都没起**的状态下，agents 主题根本不会有广播 —— 浏览器于是拿到一条 200 的空流，
       * 看起来和"订阅被拒/没连上"一模一样。底部「本会话合计」在这种状态下必须能显示
       * 上一次跑完的账（那份数据在日志里，Host 已经算好了），所以这里主动合成一帧，
       * 哪怕内容全是空的。
       */
      /* 首帧给真实会话清单（session.list）：这一帧的作用是让 EventSource 立刻有数据、
         把「连上了但没东西」与「根本没连上」区分开。真实 activity/usage 由
         Host 的下一次广播补上。 */
      try {
        const snapshot = await client.call("session.list", {}).catch(() => null);
        encode({ type: "agents", sessions: snapshot?.sessions ?? [], activity: [], usage: [] });
      } catch (error) {
        console.error("[agents/events] 补首帧失败：", error);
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
