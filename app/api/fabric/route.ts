import { NextResponse } from "../../../lib/next-server-shim.ts";
import { getRequestId, jsonError } from "../../../lib/api-error.ts";
import { validateRequestOrigin } from "../../../lib/auth-policy.ts";
import { getAgentHostClient } from "../../../lib/agent-host-client.ts";
import { jsonAgentHostError } from "../../../lib/agent-host-http.ts";
import {
  buildInboundRows,
  buildPeerRows,
  buildTaskRows,
  summarize,
} from "../../../agent-host/fabric/fabric-view.ts";

export const dynamic = "force-dynamic";

/**
 * GET /api/fabric — 跨机机器面板的一次性快照。
 *
 * 单独一条路由（而不是塞在 /api/fleet 里）：舰队是本机常驻 Agent，机器是远端已配对设备，
 * 两者生命周期与权限模型都不同，混在一起会让「谁能看到什么」变得含糊。
 */
export async function GET(req: Request) {
  try {
    const payload = await fabricSnapshot();
    return NextResponse.json(payload, { headers: { "x-request-id": getRequestId(req) } });
  } catch (error) {
    return jsonAgentHostError(req, error, { route: "/api/fabric", method: "GET" });
  }
}

/**
 * 面板需要的一切都在服务端算好：在线判定、档位措辞、剩余时间都不交给组件，
 * 否则同一个状态会在面板和调度侧显示成两种样子。
 */
async function fabricSnapshot() {
  const client = getAgentHostClient();
  const raw = (await client.call("fabric.snapshot", {})) as {
    nodeId?: string;
    publicKey?: string;
    displayName?: string;
    port?: number;
    discoverable?: boolean;
    discoveryTargets?: string[];
    peers?: never[];
    loads?: never[];
    tasks?: never[];
    inboundTasks?: never[];
  };
  const pending = (await client.call("fabric.pending", {})) as {
    inbound?: unknown[];
    outbound?: unknown[];
    denied?: string[];
  };
  // 出站配对请求的收尾：先对账任务，再（只在有出站请求时）探一次配对结果。
  await client.call("fabric.reconcile", {}).catch(() => null);
  if (Array.isArray(pending.outbound) && pending.outbound.length > 0) {
    await client.call("fabric.resolvePair", {}).catch(() => null);
  }
  const inboundRequests = Array.isArray(pending.inbound) ? pending.inbound : [];
  const outboundRequests = Array.isArray(pending.outbound) ? pending.outbound : [];
  const deniedRequests = Array.isArray(pending.denied) ? pending.denied : [];
  const peers = buildPeerRows(raw.peers ?? [], raw.loads ?? []);
  const tasks = buildTaskRows(raw.tasks ?? []);
  // 入站任务：本机替别人跑的那些。发出去的和收回来的必须能分开看。
  const inboundTasks = buildInboundRows(raw.inboundTasks ?? [], raw.peers ?? []);
  return {
    inboundRequests,
    outboundRequests,
    deniedRequests,
    nodeId: raw.nodeId ?? "",
    publicKey: raw.publicKey ?? "",
    displayName: raw.displayName ?? "",
    port: raw.port ?? 0,
    discoverable: raw.discoverable === true,
    discoveryTargets: Array.isArray(raw.discoveryTargets) ? raw.discoveryTargets : [],
    peers,
    tasks,
    inboundTasks,
    summary: summarize(peers, tasks),
  };
}

/**
 * POST /api/fabric — 所有写操作与按需读取都在这里。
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
  const ok = (result: unknown) =>
    NextResponse.json(result, { headers: { "x-request-id": getRequestId(req) } });
  try {
    switch (body.action) {
      case "fabric.pair": {
        const result = await client.call("fabric.pair", {
          nodeId: String(body.nodeId ?? "").trim(),
          publicKey: String(body.publicKey ?? "").trim(),
          name: String(body.name ?? "").trim(),
          address: String(body.address ?? "").trim(),
          port: Number(body.port ?? 0),
          grants: String(body.grants ?? "read-only"),
          ...(typeof body.sas === "string" ? { sas: body.sas.trim() } : {}),
        });
        return ok(result);
      }
      case "fabric.requestPair": {
        const result = await client.call("fabric.requestPair", {
          address: String(body.address ?? "").trim(),
          port: Number(body.port ?? 0),
          ...(typeof body.name === "string" && body.name.trim() ? { name: body.name.trim() } : {}),
        });
        return ok(result);
      }
      case "fabric.confirmPair": {
        const result = await client.call("fabric.confirmPair", {
          nodeId: String(body.nodeId ?? "").trim(),
          accept: body.accept !== false,
          ...(typeof body.grants === "string" ? { grants: body.grants } : {}),
          ...(typeof body.name === "string" && body.name.trim() ? { name: body.name.trim() } : {}),
        });
        return ok(result);
      }
      case "fabric.unpair": {
        const result = await client.call("fabric.unpair", { nodeId: String(body.nodeId ?? "") });
        return ok(result);
      }
      case "fabric.dispatch": {
        // pin：人钉住的那台机器，跳过打分直接给它（忙也排队）。

        const result = await client.call("fabric.dispatch", {
          prompt: String(body.prompt ?? ""),
          estimatedMs: Number(body.estimatedMs ?? 0),
          deadlineClass: String(body.deadlineClass ?? "build"),
          labels: Array.isArray(body.labels) ? body.labels : [],
          workspaceHint: typeof body.workspaceHint === "string" ? body.workspaceHint : "",
          ...(typeof body.pin === "string" && body.pin ? { pin: body.pin } : {}),
          // 面板派出的任务默认保留续跑会话，这样复杂任务能接着追问。
          continuable: body.continuable !== false,
        });
        return ok(result);
      }
      case "fabric.followup": {
        const result = await client.call("fabric.followup", {
          ...(typeof body.sessionId === "string" ? { sessionId: body.sessionId } : {}),
          ...(typeof body.taskId === "string" ? { taskId: body.taskId } : {}),
          prompt: String(body.prompt ?? ""),
          ...(typeof body.deadlineClass === "string" ? { deadlineClass: body.deadlineClass } : {}),
        });
        return ok(result);
      }
      case "fabric.closeSession": {
        const result = await client.call("fabric.closeSession", {
          sessionId: String(body.sessionId ?? ""),
        });
        return ok(result);
      }
      case "fabric.cancelInbound": {
        const result = await client.call("fabric.cancelInbound", {
          taskId: String(body.taskId ?? ""),
        });
        return ok(result);
      }
      case "fabric.diff": {
        const result = await client.call("fabric.diff", { taskId: String(body.taskId ?? "") });
        return ok(result);
      }
      case "fabric.applyDiff": {
        const result = await client.call("fabric.applyDiff", {
          taskId: String(body.taskId ?? ""),
          ...(typeof body.repo === "string" && body.repo.trim() ? { repo: body.repo.trim() } : {}),
          ...(typeof body.dryRun === "boolean" ? { dryRun: body.dryRun } : {}),
        });
        return ok(result);
      }
      case "fabric.reconcile": {
        return ok(await client.call("fabric.reconcile", {}));
      }
      case "fabric.resolvePair": {
        return ok(await client.call("fabric.resolvePair", {}));
      }
      case "fabric.sweep": {
        return ok(await client.call("fabric.sweep", {}));
      }
      case "fabric.scan": {
        const result = await client.call("fabric.scan", { force: body.force === true });
        return ok(result);
      }
      case "fabric.setDiscoverable": {
        const result = await client.call("fabric.setDiscoverable", { enabled: body.enabled === true });
        return ok(result);
      }
      case "fabric.setDiscoveryTargets": {
        const result = await client.call("fabric.setDiscoveryTargets", { targets: body.targets ?? [] });
        return ok(result);
      }
      case "fabric.pairNearby": {
        const result = await client.call("fabric.pairNearby", {
          nodeId: String(body.nodeId ?? "").trim(),
          ...(typeof body.name === "string" && body.name.trim() ? { name: body.name.trim() } : {}),
        });
        return ok(result);
      }
      case "fabric.discover": {
        const result = await client.call("fabric.discover", { wantNode: String(body.wantNode ?? "") });
        return ok(result);
      }
      default:
        return jsonError(req, 400, "unknown action");
    }
  } catch (error) {
    return jsonAgentHostError(req, error, { route: "/api/fabric", method: "POST" });
  }
}
