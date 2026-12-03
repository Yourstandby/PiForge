import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

/**
 * 项目需要信任时**必须弹卡片** —— 这三条链路以前都是静默的：
 * 1. 旧会话发 prompt（冷路径 409 只剩一句 "HTTP 409"）；
 * 2. 事件流被闸门挡住（EventSource 读不到 409 的 body，只表现为断流重连）；
 * 3. rpi 底座建会话（/api/rpi/sessions 压根没有闸门）。
 */
const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

const has = (haystack: string, needle: string) => haystack.includes(needle);

test("旧会话发 prompt 时 409 交给信任卡片，而不是直接抛 HTTP 409", () => {
  const src = read("./use-session-commands.ts");
  const start = src.indexOf("connectEvents(realId)");
  // 窗口直接圈到 handleSend 尾部：分支内部还有一层 set_model 的 try/catch。
  const block = src.slice(start, src.indexOf("const handleAgentModeChange"));
  assert.ok(start > 0, "找不到旧会话分支");
  assert.ok(has(block, "sendAgentCommand("), "旧会话分支必须走 sendAgentCommand");
  assert.ok(has(block, "promptTrust,"), "必须把 promptTrust 传给 sendAgentCommand");
});

test("rpi 建会话也走同一条闸门", () => {
  const src = read("./use-session-commands.ts");
  const start = src.indexOf("const handle = await ensureRpiSession(");
  assert.ok(start > 0, "找不到 ensureRpiSession 调用");
  const call = src.slice(start, src.indexOf(");", start));
  assert.ok(has(call, "{ promptTrust }"), "建 rpi 会话必须带 promptTrust");
  assert.ok(
    has(read("./rpi-session-api.ts"), "ensureTrustThenFetch(url, init, deps.promptTrust, fetchImpl)"),
    "rpi-session-api 必须走 ensureTrustThenFetch",
  );
});

test("/api/rpi/sessions 在起会话之前评估信任，需要时回 409 payload", () => {
  const src = read("../../app/api/rpi/sessions/route.ts");
  const postIdx = src.indexOf("export async function POST");
  const gateIdx = src.indexOf('client.call("trust.evaluate"', postIdx);
  const createIdx = src.indexOf('"rpi.create"', postIdx);
  assert.ok(postIdx > 0, "找不到 POST");
  assert.ok(gateIdx > postIdx, "POST 必须评估信任");
  assert.ok(createIdx > gateIdx, "闸门必须早于 rpi.create");
  assert.ok(has(src, "status: 409"), "需要信任时必须回 409");
});

test("事件流断流时探一次闸门，需要信任就把 payload 交给 UI", () => {
  const mgr = read("./agent-events-manager.ts");
  assert.ok(has(mgr, "setNeedsTrustHandler"), "manager 要能把 needsTrust 交给 UI");
  assert.ok(has(mgr, "/events?probe=trust"), "断流时用探针问一次闸门");
  const errIdx = mgr.indexOf("es.onerror");
  assert.ok(errIdx > 0, "找不到 onerror");
  assert.ok(mgr.indexOf("this.probeTrust();", errIdx) > errIdx, "onerror 里要触发探针");

  const route = read("../../app/api/agent/[id]/events/route.ts");
  const probeIdx = route.indexOf('searchParams.get("probe") === "trust"');
  const ensureIdx = route.indexOf('"agent.ensure"');
  assert.ok(probeIdx > 0, "events 路由要支持 ?probe=trust");
  assert.ok(probeIdx < ensureIdx, "探针不能顺手把会话启起来");
});

test("发送链路与事件流共用同一张信任卡片，不会互相覆盖 resolver", () => {
  const src = read("../useAgentSession.ts");
  assert.ok(has(src, "trustPromptPromiseRef"), "要按 cwd 复用同一个 promise");
  assert.ok(has(src, "pending.cwd === payload.cwd"));
  assert.ok(has(src, "onNeedsTrust: handleStreamNeedsTrust"));
  assert.ok(has(read("./use-agent-events.ts"), "manager.setNeedsTrustHandler"));
});

test("sendAgentCommand 认得 409 needsTrust", () => {
  const src = read("../../lib/agent-client.ts");
  assert.ok(has(src, "ensureTrustThenFetch(url, init, promptTrust)"));
  assert.ok(has(src, "promptTrust?"), "可选参数，其它命令调用不受影响");
});
