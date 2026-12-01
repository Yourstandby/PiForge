import { NextResponse } from "../../../lib/next-server-shim.ts";
import { getRequestId, jsonError } from "../../../lib/api-error.ts";
import { validateRequestOrigin } from "../../../lib/auth-policy.ts";
import { getAgentHostClient } from "../../../lib/agent-host-client.ts";
import { jsonAgentHostError } from "../../../lib/agent-host-http.ts";
import { buildPeerRows, buildTaskRows, summarize } from "../../../agent-host/fabric/fabric-view.ts";

export const dynamic = "force-dynamic";

/** GET /api/fleet — 常驻舰队配置 + 当前存活的舰队 Agent。 */
export async function GET(req: Request) {
  try {
    // ?fabric=1 才带上跨机机器列表：老客户端拿到的形状一个字节都不变。
    const wantsFabric = new URL(req.url).searchParams.get("fabric") === "1";
    const snapshot = await getAgentHostClient().call("fleet.list", {});
    if (!wantsFabric) {
      return NextResponse.json(snapshot, { headers: { "x-request-id": getRequestId(req) } });
    }
    const fabric = await fabricSnapshot();
    return NextResponse.json(
      { ...(snapshot as Record<string, unknown>), fabric },
      { headers: { "x-request-id": getRequestId(req) } },
    );
  } catch (error) {
    return jsonAgentHostError(req, error, { route: "/api/fleet", method: "GET" });
  }
}

/**
 * 面板需要的一切都在这里算好：在线判定、档位措辞、剩余时间都不交给组件，
 * 否则同一个状态会在面板和调度里显示成两种样子。
 */
async function fabricSnapshot() {
  const raw = (await getAgentHostClient().call("fabric.snapshot", {})) as {
    nodeId?: string;
    publicKey?: string;
    displayName?: string;
    port?: number;
    peers?: never[];
    loads?: never[];
    tasks?: never[];
  };
  const pending = (await getAgentHostClient().call("fabric.pending", {})) as {
    inbound?: unknown[];
    outbound?: unknown[];
    denied?: string[];
  };
  // 出站请求每次探一次对端是否已允许：未配对连接上没有可信的事件通道，只能主动探。
  await getAgentHostClient()
    .call("fabric.reconcile", {})
    .catch(() => null);
  // 有出站请求才去探：探测要拨号，没请求时不该每轮都付这个代价。
  if (Array.isArray(pending.outbound) && pending.outbound.length > 0) {
    await getAgentHostClient()
      .call("fabric.resolvePair", {})
      .catch(() => null);
  }
  const inboundRequests = Array.isArray(pending.inbound) ? pending.inbound : [];
  const outboundRequests = Array.isArray(pending.outbound) ? pending.outbound : [];
  const deniedRequests = Array.isArray(pending.denied) ? pending.denied : [];
  const peers = buildPeerRows(raw.peers ?? [], raw.loads ?? []);
  const tasks = buildTaskRows(raw.tasks ?? []);
  return {
    inboundRequests,
    outboundRequests,
    deniedRequests,
    nodeId: raw.nodeId ?? "",
    publicKey: raw.publicKey ?? "",
    displayName: raw.displayName ?? "",
    port: raw.port ?? 0,
    peers,
    tasks,
    summary: summarize(peers, tasks),
  };
}

/**
 * POST /api/fleet — { action: "save" | "delete" | "import" | "wake" | "message" | "stop" }
 * 写入类动作都要求同源校验（与其它 Host 代理一致）。
 */
export async function POST(req: Request) {
  const originError = validateRequestOrigin(req);
  if (originError) return jsonError(req, 403, originError);
  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return jsonError(req, 400, "invalid JSON body");
  }
  const client = getAgentHostClient();
  try {
    switch (body.action) {
      case "save": {
        const result = await client.call("fleet.save", { profile: body.profile as never });
        return NextResponse.json(result, { headers: { "x-request-id": getRequestId(req) } });
      }
      case "delete": {
        const result = await client.call("fleet.delete", { id: String(body.id ?? "") });
        return NextResponse.json(result, { headers: { "x-request-id": getRequestId(req) } });
      }
      case "import": {
        const result = await client.call("fleet.import", { payload: body.payload });
        return NextResponse.json(result, { headers: { "x-request-id": getRequestId(req) } });
      }
      case "wake": {
        const result = await client.call("fleet.wake", {
          id: String(body.id ?? ""),
          ...(typeof body.cwd === "string" ? { cwd: body.cwd } : {}),
          ...(typeof body.parentSessionId === "string"
            ? { parentSessionId: body.parentSessionId }
            : {}),
        });
        return NextResponse.json(result, { headers: { "x-request-id": getRequestId(req) } });
      }
      case "message": {
        const result = await client.call("fleet.message", {
          id: String(body.id ?? ""),
          message: String(body.message ?? ""),
        });
        return NextResponse.json(result, { headers: { "x-request-id": getRequestId(req) } });
      }
      case "stop": {
        const result = await client.call("herdr.stop", { id: String(body.id ?? "") });
        return NextResponse.json(result, { headers: { "x-request-id": getRequestId(req) } });
      }
      // ---- 跨机 Fabric：与 /api/fleet 同一入口，避免为一个面板新增一条独立路由 ----
      case "fabric.reconcile": {
        const result = await client.call("fabric.reconcile", {});
        return NextResponse.json(result, { headers: { "x-request-id": getRequestId(req) } });
      }
      case "fabric.applyDiff": {
        const result = await client.call("fabric.applyDiff", {
          taskId: String(body.taskId ?? ""),
          ...(typeof body.repo === "string" && body.repo.trim() ? { repo: body.repo.trim() } : {}),
          ...(typeof body.dryRun === "boolean" ? { dryRun: body.dryRun } : {}),
        });
        return NextResponse.json(result, { headers: { "x-request-id": getRequestId(req) } });
      }
      case "fabric.diff": {
        const result = await client.call("fabric.diff", { taskId: String(body.taskId ?? "") });
        return NextResponse.json(result, { headers: { "x-request-id": getRequestId(req) } });
      }
      case "fabric.sweep": {
        const result = await client.call("fabric.sweep", {});
        return NextResponse.json(result, { headers: { "x-request-id": getRequestId(req) } });
      }
      case "fabric.pair": {
        // 配对：另一端把自己的 nodeId / 公钥 / 地址显示在同一个面板里，这边抄过来 +
        // 核对两端相同的 6 位对照码。确认前不写任何持久化状态。
        const result = await client.call("fabric.pair", {
          nodeId: String(body.nodeId ?? "").trim(),
          publicKey: String(body.publicKey ?? "").trim(),
          name: String(body.name ?? "").trim(),
          address: String(body.address ?? "").trim(),
          port: Number(body.port ?? 0),
          grants: String(body.grants ?? "read-only"),
          ...(typeof body.sas === "string" ? { sas: body.sas.trim() } : {}),
        });
        return NextResponse.json(result, { headers: { "x-request-id": getRequestId(req) } });
      }
      case "fabric.requestPair": {
        const result = await client.call("fabric.requestPair", {
          address: String(body.address ?? "").trim(),
          port: Number(body.port ?? 0),
          ...(typeof body.name === "string" && body.name.trim() ? { name: body.name.trim() } : {}),
        });
        return NextResponse.json(result, { headers: { "x-request-id": getRequestId(req) } });
      }
      case "fabric.confirmPair": {
        const result = await client.call("fabric.confirmPair", {
          nodeId: String(body.nodeId ?? "").trim(),
          accept: body.accept !== false,
          ...(typeof body.grants === "string" ? { grants: body.grants } : {}),
          ...(typeof body.name === "string" && body.name.trim() ? { name: body.name.trim() } : {}),
        });
        return NextResponse.json(result, { headers: { "x-request-id": getRequestId(req) } });
      }
      case "fabric.unpair": {
        const result = await client.call("fabric.unpair", { nodeId: String(body.nodeId ?? "") });
        return NextResponse.json(result, { headers: { "x-request-id": getRequestId(req) } });
      }
      case "fabric.dispatch": {
        const result = await client.call("fabric.dispatch", {
          prompt: String(body.prompt ?? ""),
          estimatedMs: Number(body.estimatedMs ?? 0),
          deadlineClass: String(body.deadlineClass ?? "build"),
          labels: Array.isArray(body.labels) ? body.labels : [],
          workspaceHint: typeof body.workspaceHint === "string" ? body.workspaceHint : "",
        });
        return NextResponse.json(result, { headers: { "x-request-id": getRequestId(req) } });
      }
      default:
        return jsonError(req, 400, "unknown action");
    }
  } catch (error) {
    return jsonAgentHostError(req, error, { route: "/api/fleet", method: "POST" });
  }
}
