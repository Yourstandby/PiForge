#!/usr/bin/env node
/**
 * MCP server（stdio）：任何支持 MCP 的 agent 端（Claude Desktop / Cursor / Cline / Zed / Codex…）
 * 配一行就能跨机派活。
 *
 * 为什么只有四个 tool：控制面已经是「逐行 JSON 的命名管道」，MCP 在这里只做翻译，
 * 不重复长协议。工具越少，模型选错的概率越低。
 *
 *   fabric_peers    这台机器和已配对的机器都在不在
 *   fabric_dispatch 把任务派给某台机器（或让它自动挑）
 *   fabric_status   任务到哪一步了
 *   fabric_fetch    把对端回传的 patch 取回来
 */
import { callDaemon, DEFAULT_AGENT_DIR } from "../../fabric/src/daemon.ts";

const PROTOCOL_VERSION = "2024-11-05";

function argOf(argv: readonly string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

const agentDir = argOf(process.argv.slice(2), "--agent-dir") ?? DEFAULT_AGENT_DIR;

const TOOLS = [
  {
    name: "fabric_peers",
    description:
      "本机身份与已配对机器的在线状态（nodeId/名字/档位/队列/心跳）。派活前先看这个，确认目标在线。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "fabric_dispatch",
    description:
      "把任务派给另一台已配对机器执行。对方在自己的隔离 worktree 里跑它的 agent，结果与 patch 回传。耗时超过 1 分钟的任务才值得派；短活留在本地。",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "要对方做的事，写成完整任务描述（对方看不到本机上下文）。" },
        to: { type: "string", description: "目标 nodeId；不给则按负载/标签自动挑。" },
        deadline: { type: "string", enum: ["quick", "build", "long"], description: "默认 build。" },
        estimatedMs: { type: "number", description: "预计耗时（毫秒），用于选机与超时。" },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
  },
  {
    name: "fabric_status",
    description: "任务状态：state / 摘要 / 进度。给 taskId 看单条，不给则列全部。",
    inputSchema: {
      type: "object",
      properties: { taskId: { type: "string" } },
      additionalProperties: false,
    },
  },
  {
    name: "fabric_fetch",
    description: "取回某条远程任务回传的 patch（unified diff）。先看 patch，再决定要不要在本机应用。",
    inputSchema: {
      type: "object",
      properties: { taskId: { type: "string" } },
      required: ["taskId"],
      additionalProperties: false,
    },
  },
] as const;

type Params = Record<string, unknown>;

function toContent(text: string, isError = false) {
  return { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) };
}

async function callTool(name: string, args: Params): Promise<Record<string, unknown>> {
  switch (name) {
    case "fabric_peers":
      return toContent(JSON.stringify((await callDaemon(agentDir, "fabric.snapshot")).result ?? null, null, 2));
    case "fabric_status": {
      const taskId = typeof args.taskId === "string" ? args.taskId : "";
      const reply = await callDaemon(agentDir, "fabric.status", taskId ? { taskId } : {});
      return reply.ok ? toContent(JSON.stringify(reply.result, null, 2)) : toContent(JSON.stringify(reply.error), true);
    }
    case "fabric_dispatch": {
      const reply = await callDaemon(agentDir, "fabric.dispatch", {
        prompt: typeof args.prompt === "string" ? args.prompt : "",
        ...(typeof args.to === "string" ? { to: args.to } : {}),
        ...(typeof args.deadline === "string" ? { deadlineClass: args.deadline } : {}),
        ...(typeof args.estimatedMs === "number" ? { estimatedMs: args.estimatedMs } : {}),
      });
      return reply.ok ? toContent(JSON.stringify(reply.result, null, 2)) : toContent(JSON.stringify(reply.error), true);
    }
    case "fabric_fetch": {
      const reply = await callDaemon(agentDir, "fabric.diff", {
        taskId: typeof args.taskId === "string" ? args.taskId : "",
      });
      return reply.ok ? toContent(JSON.stringify(reply.result, null, 2)) : toContent(JSON.stringify(reply.error), true);
    }
    default:
      return toContent(`unknown tool: ${name}`, true);
  }
}

function reply(id: unknown, result: unknown): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
}

function fail(id: unknown, code: number, message: string): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } })}\n`);
}

async function handle(request: Record<string, unknown>): Promise<void> {
  const id = request.id;
  const method = typeof request.method === "string" ? request.method : "";
  // 通知（没有 id）不需要回包。
  if (id === undefined) return;
  if (method === "initialize") {
    reply(id, {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { tools: {} },
      serverInfo: { name: "piforge-fabric", version: "0.1.0" },
    });
    return;
  }
  if (method === "ping") {
    reply(id, {});
    return;
  }
  if (method === "tools/list") {
    reply(id, { tools: TOOLS });
    return;
  }
  if (method === "tools/call") {
    const params = (request.params ?? {}) as Params;
    const name = typeof params.name === "string" ? params.name : "";
    const args = (params.arguments ?? {}) as Params;
    try {
      reply(id, await callTool(name, args));
    } catch (error) {
      reply(id, toContent(error instanceof Error ? error.message : String(error), true));
    }
    return;
  }
  fail(id, -32601, `method not found: ${method}`);
}

let buffer = "";
let queue: Promise<void> = Promise.resolve();
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    queue = queue.then(() => handle(parsed)).catch(() => undefined);
  }
});
// stdout 是协议通道：任何调试输出都必须走 stderr。
process.on("uncaughtException", (error) => {
  process.stderr.write(`piforge-fabric-mcp: ${error.message}\n`);
});
