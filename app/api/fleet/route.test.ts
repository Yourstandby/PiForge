import test from "node:test";
import assert from "node:assert/strict";
import { GET, POST } from "./route.ts";

type StubCall = { method: string; params: Record<string, unknown> };

function stubClient(handler: (method: string, params: Record<string, unknown>) => unknown) {
  const previous = globalThis.__piforgeAgentHostClient;
  const calls: StubCall[] = [];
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

const profile = {
  id: "fleet-auditor",
  name: "auditor",
  systemPrompt: "只读审计",
  tools: ["read", "grep"],
  persistent: true,
  createdAt: 1,
  updatedAt: 2,
};

test("GET /api/fleet returns profiles and live agents", async () => {
  const stub = stubClient((method) => {
    assert.equal(method, "fleet.list");
    return { profiles: [profile], agents: [] };
  });
  try {
    const res = await GET(new Request("http://localhost/api/fleet"));
    assert.equal(res.status, 200);
    const body = (await res.json()) as { profiles: unknown[]; agents: unknown[] };
    assert.equal(body.profiles.length, 1);
    assert.equal(body.agents.length, 0);
    assert.equal(stub.calls[0].method, "fleet.list");
  } finally {
    stub.restore();
  }
});

test("POST /api/fleet save / wake / message map to host methods", async () => {
  const stub = stubClient((method, params) => {
    if (method === "fleet.save") return { profile: { ...profile, id: "fleet-new" } };
    if (method === "fleet.wake") return { agent: { id: "herdr-1", name: params.id } };
    if (method === "fleet.message") return { ok: true, agent: { id: params.id }, text: "摘要" };
    if (method === "herdr.stop") return { ok: true };
    throw new Error(`unexpected method ${method}`);
  });
  try {
    const save = await POST(
      new Request("http://localhost/api/fleet", {
        method: "POST",
        headers: { "Content-Type": "application/json", origin: "http://localhost" },
        body: JSON.stringify({ action: "save", profile }),
      }),
    );
    assert.equal(save.status, 200);

    const wake = await POST(
      new Request("http://localhost/api/fleet", {
        method: "POST",
        headers: { "Content-Type": "application/json", origin: "http://localhost" },
        body: JSON.stringify({ action: "wake", id: "fleet-new" }),
      }),
    );
    assert.equal(wake.status, 200);

    const message = await POST(
      new Request("http://localhost/api/fleet", {
        method: "POST",
        headers: { "Content-Type": "application/json", origin: "http://localhost" },
        body: JSON.stringify({ action: "message", id: "herdr-1", message: "hi" }),
      }),
    );
    assert.equal(message.status, 200);
    assert.deepEqual(
      stub.calls.map((call) => call.method),
      ["fleet.save", "fleet.wake", "fleet.message"],
    );
    assert.deepEqual(stub.calls[2].params, { id: "herdr-1", message: "hi" });
  } finally {
    stub.restore();
  }
});

test("POST /api/fleet rejects unknown actions", async () => {
  const stub = stubClient(() => ({ ok: true }));
  try {
    const res = await POST(
      new Request("http://localhost/api/fleet", {
        method: "POST",
        headers: { "Content-Type": "application/json", origin: "http://localhost" },
        body: JSON.stringify({ action: "nope" }),
      }),
    );
    assert.equal(res.status, 400);
    assert.equal(stub.calls.length, 0);
  } finally {
    stub.restore();
  }
});

test("GET /api/fleet?fabric=1 带上跨机机器视图，且在线/超时判定在服务端完成", async () => {
  const client = stubClient((method) => {
    if (method === "fleet.list") return { profiles: [], agents: [] };
    if (method === "fabric.pending") return { inbound: [], outbound: [] };
    if (method === "fabric.reconcile") return { lost: [], done: [] };
    if (method === "fabric.snapshot") {
      return {
        nodeId: "0123456789abcdef",
        port: 7788,
        peers: [
          {
            nodeId: "fedcba9876543210",
            name: "机-B",
            address: "192.168.1.20",
            port: 7788,
            grants: "workspace-rw+bash",
            features: ["fabric.task.v1"],
            appVersion: "0.12.5",
            pairedAt: Date.now(),
            createdAt: Date.now(),
            updatedAt: Date.now(),
            lastSeenAt: Date.now(),
          },
        ],
        // 心跳 1s：在线
        loads: [{ nodeId: "fedcba9876543210", online: true, queueDepth: 0, hbAgeMs: 1_000, labels: ["build"] }],
        tasks: [],
      };
    }
    throw new Error(`unexpected method ${method}`);
  });
  try {
    const response = await GET(new Request("http://localhost/api/fleet?fabric=1"));
    assert.equal(response.status, 200);
    const body = (await response.json()) as { fabric?: Record<string, never> };
    assert.ok(body.fabric);
    const peers = body.fabric.peers as unknown as {
      online: boolean;
      grantsLabel: string;
      endpoint: string;
      labels: string[];
    }[];
    assert.equal(peers.length, 1);
    assert.equal(peers[0].online, true);
    assert.equal(peers[0].grantsLabel, "可读写 + 执行命令");
    assert.equal(peers[0].endpoint, "192.168.1.20:7788");
    assert.deepEqual(peers[0].labels, ["build"]);
    const summary = body.fabric.summary as unknown as { online: number; peers: number };
    assert.deepEqual(summary, { online: 1, peers: 1, running: 0, needsAttention: 0 });
    assert.equal(client.calls.some((call) => call.method === "fabric.snapshot"), true);
  } finally {
    client.restore();
  }
});

test("不带 ?fabric=1 时响应形状一个字都不变（老客户端不受影响）", async () => {
  const client = stubClient(() => ({ profiles: [], agents: [] }));
  try {
    const response = await GET(new Request("http://localhost/api/fleet"));
    const body = (await response.json()) as Record<string, unknown>;
    assert.deepEqual(Object.keys(body).sort(), ["agents", "profiles"]);
    assert.equal(client.calls.some((call) => call.method === "fabric.snapshot"), false);
  } finally {
    client.restore();
  }
});


test("POST /api/fleet action=fabric.pair 映射到 host 方法，且默认只读档位", async () => {
  const client = stubClient(() => ({ peer: { nodeId: "0123456789abcdef" }, sas: "123456" }));
  try {
    const response = await POST(
      new Request("http://localhost/api/fleet", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://localhost", host: "localhost" },
        body: JSON.stringify({
          action: "fabric.pair",
          nodeId: "0123456789abcdef",
          publicKey: "AAA=",
          name: "机-B",
          address: "192.168.1.20",
          port: 7788,
          sas: "123456",
        }),
      }),
    );
    assert.equal(response.status, 200);
    const call = client.calls.find((entry) => entry.method === "fabric.pair");
    assert.ok(call, "应该调用 fabric.pair");
    assert.equal(call.params.nodeId, "0123456789abcdef");
    assert.equal(call.params.port, 7788);
    assert.equal(call.params.sas, "123456");
    assert.equal(call.params.grants, "read-only");
  } finally {
    client.restore();
  }
});

test("GET fabric 视图带出本机身份（对方要抄的 nodeId 与公钥）", async () => {
  const client = stubClient((method) => {
    if (method === "fleet.list") return { profiles: [], agents: [] };
    if (method === "fabric.pending") return { inbound: [], outbound: [] };
    if (method === "fabric.reconcile") return { lost: [], done: [] };
    return {
      nodeId: "0123456789abcdef",
      publicKey: "PUBLIC_KEY_BASE64",
      displayName: "PC-1-012345",
      port: 7788,
      peers: [],
      loads: [],
      tasks: [],
    };
  });
  try {
    const response = await GET(new Request("http://localhost/api/fleet?fabric=1"));
    const body = (await response.json()) as { fabric: Record<string, unknown> };
    assert.equal(body.fabric.publicKey, "PUBLIC_KEY_BASE64");
    assert.equal(body.fabric.displayName, "PC-1-012345");
  } finally {
    client.restore();
  }
});


test("POST /api/fleet action=fabric.diff 把 taskId 转给 host", async () => {
  const client = stubClient(() => ({ taskId: "aaaaaaaaaaaaaaaa", text: "diff --git a/x b/x", bytes: 20, truncated: false, files: ["x"] }));
  try {
    const response = await POST(
      new Request("http://localhost/api/fleet", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://localhost", host: "localhost" },
        body: JSON.stringify({ action: "fabric.diff", taskId: "aaaaaaaaaaaaaaaa" }),
      }),
    );
    assert.equal(response.status, 200);
    const call = client.calls.find((entry) => entry.method === "fabric.diff");
    assert.ok(call);
    assert.equal(call.params.taskId, "aaaaaaaaaaaaaaaa");
  } finally {
    client.restore();
  }
});

