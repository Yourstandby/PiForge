/**
 * agui-tail：外部客户端的最小样例，也是桌面端唯一的外部入口。
 *
 * 不开端口：读 ~/.piforge/host-<pid>.json 拿到宿主管道与 launch token，走同一套
 * NDJSON 协议订阅一个会话，把协议事件（agui）按 NDJSON 打到 stdout。
 *
 *   node scripts/agui-tail.mjs --session <sessionId> [--fromSeq <n>]
 */
import { createAgentHostClient } from "../lib/agent-host-client.ts";
import { findLiveDiscovery } from "../agent-host/client-discovery.ts";

function argValue(name) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const sessionId = argValue("session");
if (!sessionId) {
  console.error("用法：node scripts/agui-tail.mjs --session <sessionId> [--fromSeq <n>]");
  process.exit(2);
}
const fromSeqRaw = argValue("fromSeq");
const fromSeq = fromSeqRaw !== undefined ? Number(fromSeqRaw) : undefined;
if (fromSeq !== undefined && !Number.isFinite(fromSeq)) {
  console.error("--fromSeq 必须是数字");
  process.exit(2);
}

const discovery = findLiveDiscovery();
if (!discovery) {
  console.error("没找到活着的 PiForge host（~/.piforge/host-*.json）。先启动桌面端或 npm run dev。");
  process.exit(1);
}

// 客户端的构造读环境变量，必须在建实例之前设好。
process.env.PIFORGE_AGENT_ENDPOINT = discovery.endpoint;
process.env.PIFORGE_AGENT_TOKEN = discovery.token;

const client = createAgentHostClient();

try {
  const subscription = await client.subscribeAgent(
    sessionId,
    (_event, _seq, agui) => {
      for (const event of agui ?? []) process.stdout.write(`${JSON.stringify(event)}\n`);
    },
    fromSeq !== undefined ? { fromSeq } : {},
  );
  const stop = () => {
    subscription.close();
    client.close();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
} catch (error) {
  console.error(`订阅失败：${error instanceof Error ? error.message : String(error)}`);
  client.close();
  process.exit(1);
}
