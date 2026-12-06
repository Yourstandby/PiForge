import test from "node:test";
import assert from "node:assert/strict";
import { GET } from "./route.ts";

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

const payload = {
  iteration: {
    current: { id: "iter-1", requirement: "r", startedAt: 1, finishedAt: null, outcome: null, verified: 1, total: 2, inheritance: "partial" },
    history: [],
  },
  tasks: [{ taskId: "t1", rounds: 2, lastEvent: "verify", lastOk: false, lastFingerprint: "fp-1", skills: ["rust-anything"] }],
};

test("GET /api/loop/status 用 cwd 代理 loop.status", async () => {
  const stub = stubClient(() => payload);
  try {
    const res = await GET(new Request("http://localhost/api/loop/status?cwd=" + encodeURIComponent("D:/repo")));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), payload);
    assert.equal(stub.calls[0]?.method, "loop.status");
    assert.deepEqual(stub.calls[0]?.params, { cwd: "D:/repo" });
  } finally {
    stub.restore();
  }
});

test("缺 cwd 直接 400，不打扰 Host", async () => {
  const stub = stubClient(() => payload);
  try {
    const res = await GET(new Request("http://localhost/api/loop/status"));
    assert.equal(res.status, 400);
    assert.equal(stub.calls.length, 0);
  } finally {
    stub.restore();
  }
});

test("cwd 只有空格也算缺", async () => {
  const stub = stubClient(() => payload);
  try {
    const res = await GET(new Request("http://localhost/api/loop/status?cwd=%20%20"));
    assert.equal(res.status, 400);
    assert.equal(stub.calls.length, 0);
  } finally {
    stub.restore();
  }
});
