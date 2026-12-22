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
  return {
    calls,
    restore: () => {
      globalThis.__piforgeAgentHostClient = previous;
    },
  };
}

test("GET /api/subagents proxies the host list", async () => {
  const stub = stubClient(() => ({
    agents: [
      {
        id: "subagent-1",
        name: "researcher",
        task: "look around",
        parentSessionId: "s1",
        status: "running",
        startedAt: 1,
        endedAt: null,
        durationMs: 2,
        output: "",
        toolCalls: [],
      },
    ],
  }));
  try {
    const res = await GET(new Request("http://localhost/api/subagents"));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.agents[0].name, "researcher");
    assert.equal(stub.calls[0]?.method, "subagents.list");
  } finally {
    stub.restore();
  }
});

/**
 * 钉住保留：开关必须真的打到 Host —— 它是"这条记录能不能被回收"的唯一依据，
 * 只在界面翻转的话，人以为钉住了，后台照样把明细收干净。
 */
test("POST /api/subagents pins and unpins a child", async () => {
  const stub = stubClient(() => ({ ok: true }));
  try {
    const pin = await POST(
      new Request("http://localhost/api/subagents", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "resident", id: "subagent-1", resident: true }),
      }),
    );
    assert.equal(pin.status, 200);
    assert.equal(stub.calls[0]?.method, "subagents.resident");
    assert.deepEqual(stub.calls[0]?.params, { id: "subagent-1", resident: true });

    /* 缺 resident 字段 = 钉住（开关只发它要变成的那一侧，不该被理解成"取消"）。 */
    const implicit = await POST(
      new Request("http://localhost/api/subagents", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "resident", id: "subagent-2" }),
      }),
    );
    assert.equal(implicit.status, 200);
    assert.equal(stub.calls[1]?.params.resident, true);

    const unpin = await POST(
      new Request("http://localhost/api/subagents", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "resident", id: "subagent-1", resident: false }),
      }),
    );
    assert.equal(unpin.status, 200);
    assert.equal(stub.calls[2]?.params.resident, false);

    /* 缺 id 要拦在前头，别把 undefined 透给 Host。 */
    const missing = await POST(
      new Request("http://localhost/api/subagents", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "resident" }),
      }),
    );
    assert.equal(missing.status, 400);
    assert.equal(stub.calls.length, 3);
  } finally {
    stub.restore();
  }
});

test("GET /api/subagents 透传各协作场账本快照", async () => {
  const pools = { s1: { cap: 400_000, spent: 1_000, reserved: 0, remaining: 399_000 } };
  const stub = stubClient(() => ({ agents: [], pools }));
  try {
    const res = await GET(new Request("http://localhost/api/subagents"));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body.pools, pools);
  } finally {
    stub.restore();
  }
});

test("POST /api/subagents stops a child and validates input", async () => {
  const stub = stubClient(() => ({ ok: true }));
  try {
    const res = await POST(
      new Request("http://localhost/api/subagents", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "stop", id: "subagent-1" }),
      }),
    );
    assert.equal(res.status, 200);
    assert.equal((await res.json()).ok, true);
    assert.equal(stub.calls[0]?.method, "subagents.stop");
    assert.equal(stub.calls[0]?.params.id, "subagent-1");

    const badAction = await POST(
      new Request("http://localhost/api/subagents", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "kill", id: "x" }),
      }),
    );
    assert.equal(badAction.status, 400);

    const missingId = await POST(
      new Request("http://localhost/api/subagents", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "stop" }),
      }),
    );
    assert.equal(missingId.status, 400);
    assert.equal(stub.calls.length, 1);
  } finally {
    stub.restore();
  }
});

test("POST /api/subagents spawns a child from the panel", async () => {
  const stub = stubClient(() => ({ started: true }));
  try {
    const res = await POST(
      new Request("http://localhost/api/subagents", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "spawn", sessionId: "s1", cwd: "/repo", name: "perf", task: "measure" }),
      }),
    );
    assert.equal(res.status, 200);
    assert.equal(stub.calls[0]?.method, "subagents.spawn");
    assert.deepEqual(stub.calls[0]?.params, { sessionId: "s1", cwd: "/repo", name: "perf", task: "measure" });

    const missing = await POST(
      new Request("http://localhost/api/subagents", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "spawn", sessionId: "s1" }),
      }),
    );
    assert.equal(missing.status, 400);
    assert.equal(stub.calls.length, 1);
  } finally {
    stub.restore();
  }
});
