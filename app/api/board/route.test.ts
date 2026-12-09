import test from "node:test";
import assert from "node:assert/strict";
import { GET, POST } from "./route.ts";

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

test("GET /api/board proxies board.read with the session id", async () => {
  const stub = stubClient(() => ({ sessionId: "s1", head: 3, entries: [] }));
  try {
    const res = await GET(new Request("http://localhost/api/board?sessionId=s1&limit=8"));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { sessionId: "s1", head: 3, entries: [] });
    assert.equal(stub.calls[0]?.method, "board.read");
    assert.deepEqual(stub.calls[0]?.params, { sessionId: "s1", limit: 8 });
  } finally {
    stub.restore();
  }
});

test("GET /api/board 缺 sessionId 时 400，不打扰 Host", async () => {
  const stub = stubClient(() => ({}));
  try {
    const res = await GET(new Request("http://localhost/api/board"));
    assert.equal(res.status, 400);
    assert.equal(stub.calls.length, 0);
  } finally {
    stub.restore();
  }
});

test("GET /api/board 忽略非数字的 since/limit", async () => {
  const stub = stubClient(() => ({ sessionId: "s1", head: 0, entries: [] }));
  try {
    await GET(new Request("http://localhost/api/board?sessionId=s1&since=abc&limit=xyz"));
    assert.deepEqual(stub.calls[0]?.params, { sessionId: "s1" });
  } finally {
    stub.restore();
  }
});

test("POST /api/board proxies board.post and requires text", async () => {
  const stub = stubClient(() => ({
    entry: { seq: 7, at: 1, author: { id: "user:local", name: "You", role: "user" }, kind: "note", text: "hi" },
    head: 7,
  }));
  try {
    const res = await POST(
      new Request("http://localhost/api/board", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: "s1", text: "hi", kind: "claim" }),
      }),
    );
    assert.equal(res.status, 200);
    assert.equal(stub.calls[0]?.method, "board.post");
    assert.deepEqual(stub.calls[0]?.params, { sessionId: "s1", text: "hi", kind: "claim" });

    const missing = await POST(
      new Request("http://localhost/api/board", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: "s1" }),
      }),
    );
    assert.equal(missing.status, 400);
    assert.equal(stub.calls.length, 1);
  } finally {
    stub.restore();
  }
});

/**
 * assign 必须能从这里进 Host。
 *
 * 少了这条通道，结构化派活只有模型能用工具写：面板画不出「派给谁、碰哪些文件」的卡，
 * 端到端也造不出这类数据（上一轮的范围卡因此只能靠源码护栏验证）。
 */
test("POST /api/board 把 assign 原样转给 board.post，不重排不改写", async () => {
  const stub = stubClient(() => ({ entry: { seq: 9 }, head: 9 }));
  const assign = [
    { seat: "Coder", task: "改计量口径", files: ["components/collab/TaskThread.tsx"] },
    { seat: "QA", task: "跑回归", files: ["lib/collab/usage.ts"] },
  ];
  try {
    const res = await POST(
      new Request("http://localhost/api/board", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: "s1", text: "派活", assign }),
      }),
    );
    assert.equal(res.status, 200);
    /* 原样：校验只有一处（Host 侧 checkAssignContract），路由不另写一套规则。 */
    assert.deepEqual(stub.calls[0]?.params.assign, assign);
  } finally {
    stub.restore();
  }
});

test("POST /api/board 挡掉非数组的 assign：坏形状不要穿到 Host 再报错", async () => {
  const stub = stubClient(() => ({ entry: { seq: 9 }, head: 9 }));
  try {
    await POST(
      new Request("http://localhost/api/board", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: "s1", text: "派活", assign: { seat: "Coder" } }),
      }),
    );
    assert.equal("assign" in (stub.calls[0]?.params ?? {}), false);
  } finally {
    stub.restore();
  }
});
