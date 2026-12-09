import test from "node:test";
import assert from "node:assert/strict";
import { GET } from "./route.ts";

/**
 * 快照端点：agents 推送流只在 start/stop 时广播，订阅那刻不补历史。
 * 页面晚开一步就永远拿不到「现在谁在跑」，所以这条 GET 必须存在且形状稳定。
 */
function stubClient(handler: (method: string, params: Record<string, unknown>) => unknown) {
  const previous = globalThis.__piforgeAgentHostClient;
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  globalThis.__piforgeAgentHostClient = {
    call: async (method: string, params: Record<string, unknown>) => {
      calls.push({ method, params });
      return handler(method, params);
    },
  } as unknown as typeof previous;
  return { calls, restore: () => { globalThis.__piforgeAgentHostClient = previous; } };
}

test("GET /api/agents 走 session.list 并原样回 sessions", async () => {
  const stub = stubClient(() => ({ sessions: ["s1", "s2"] }));
  try {
    const res = await GET(new Request("http://localhost/api/agents"));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { sessions: ["s1", "s2"] });
    assert.equal(stub.calls[0]?.method, "session.list");
  } finally {
    stub.restore();
  }
});

test("Host 没起来时不要抛 500 之外的怪形状：sessions 至少是数组", async () => {
  const stub = stubClient(() => ({}));
  try {
    const res = await GET(new Request("http://localhost/api/agents"));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { sessions: [] });
  } finally {
    stub.restore();
  }
});
