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

const NOW = 1_700_000_000_000;

function snapshot(overrides: Record<string, unknown> = {}) {
  return {
    nodeId: "0123456789abcdef",
    publicKey: "PUBLIC_KEY_BASE64",
    displayName: "PC-1-012345",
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
        pairedAt: NOW,
        createdAt: NOW,
        updatedAt: NOW,
        lastSeenAt: NOW,
      },
    ],
    loads: [{ nodeId: "fedcba9876543210", online: true, queueDepth: 0, hbAgeMs: 1_000, labels: ["build"] }],
    tasks: [],
    ...overrides,
  };
}

function defaultHandler(overrides: Record<string, unknown> = {}) {
  return (method: string) => {
    if (method === "fabric.snapshot") return snapshot(overrides);
    if (method === "fabric.pending") return { inbound: [], outbound: [], denied: [] };
    if (method === "fabric.reconcile") return { lost: [], done: [] };
    if (method === "fabric.resolvePair") return { resolved: [], denied: [] };
    throw new Error(`unexpected method ${method}`);
  };
}

test("GET /api/fabric 返回已配对机器与在线判定（阈值在服务端定）", async () => {
  const client = stubClient(defaultHandler());
  try {
    const response = await GET(new Request("http://localhost/api/fabric"));
    assert.equal(response.status, 200);
    const body = (await response.json()) as Record<string, never>;
    const peers = body.peers as unknown as {
      online: boolean;
      grantsLabel: string;
      endpoint: string;
      labels: string[];
    }[];
    assert.equal(peers.length, 1);
    assert.equal(peers[0].online, true);
    assert.equal(peers[0].endpoint, "192.168.1.20:7788");
    assert.equal(peers[0].grantsLabel, "可读写 + 执行命令");
    assert.deepEqual(peers[0].labels, ["build"]);
    assert.deepEqual(body.summary, { online: 1, peers: 1, running: 0, needsAttention: 0 });
    assert.equal(body.publicKey, "PUBLIC_KEY_BASE64");
    assert.equal(body.displayName, "PC-1-012345");
  } finally {
    client.restore();
  }
});

test("心跳过期即离线（5 秒阈值，和选机规则同一套）", async () => {
  const client = stubClient(
    defaultHandler({
      loads: [{ nodeId: "fedcba9876543210", online: true, queueDepth: 0, hbAgeMs: 6_000, labels: [] }],
    }),
  );
  try {
    const body = (await (await GET(new Request("http://localhost/api/fabric"))).json()) as Record<
      string,
      never
    >;
    const peers = body.peers as unknown as { online: boolean }[];
    assert.equal(peers[0].online, false);
  } finally {
    client.restore();
  }
});

test("有出站配对请求时才探测（拨号有代价）", async () => {
  const idle = stubClient(defaultHandler());
  try {
    await GET(new Request("http://localhost/api/fabric"));
    assert.equal(idle.calls.some((call) => call.method === "fabric.resolvePair"), false);
  } finally {
    idle.restore();
  }
  const pending = stubClient((method) => {
    if (method === "fabric.pending") {
      return { inbound: [], outbound: [{ nodeId: "fedcba9876543210", sas: "123456" }], denied: [] };
    }
    return defaultHandler()(method);
  });
  try {
    await GET(new Request("http://localhost/api/fabric"));
    assert.equal(pending.calls.some((call) => call.method === "fabric.resolvePair"), true);
  } finally {
    pending.restore();
  }
});

test("POST 各 action 映射到对应 host 方法", async () => {
  const client = stubClient(() => ({ ok: true }));
  const post = (body: Record<string, unknown>) =>
    POST(
      new Request("http://localhost/api/fabric", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://localhost", host: "localhost" },
        body: JSON.stringify(body),
      }),
    );
  try {
    assert.equal((await post({ action: "fabric.pair", nodeId: "0123456789abcdef", publicKey: "AAA=", name: "机-B", address: "192.168.1.20", port: 7788, sas: "123456" })).status, 200);
    const pair = client.calls.find((call) => call.method === "fabric.pair");
    assert.equal(pair?.params.grants, "read-only");
    assert.equal(pair?.params.sas, "123456");

    assert.equal((await post({ action: "fabric.confirmPair", nodeId: "0123456789abcdef", accept: true, grants: "workspace-rw" })).status, 200);
    assert.equal((await post({ action: "fabric.requestPair", address: "192.168.1.20", port: 7788 })).status, 200);
    assert.equal((await post({ action: "fabric.diff", taskId: "aaaaaaaaaaaaaaaa" })).status, 200);
    assert.equal((await post({ action: "fabric.applyDiff", taskId: "aaaaaaaaaaaaaaaa", dryRun: true })).status, 200);
    assert.equal((await post({ action: "fabric.dispatch", prompt: "干活", estimatedMs: 300_000, deadlineClass: "build" })).status, 200);
    assert.equal((await post({ action: "fabric.sweep" })).status, 200);
    assert.equal(client.calls.some((call) => call.method === "fabric.applyDiff" && call.params.dryRun === true), true);
  } finally {
    client.restore();
  }
});

test("未知 action 返回 400", async () => {
  const client = stubClient(() => ({}));
  try {
    const response = await POST(
      new Request("http://localhost/api/fabric", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://localhost", host: "localhost" },
        body: JSON.stringify({ action: "fabric.nope" }),
      }),
    );
    assert.equal(response.status, 400);
  } finally {
    client.restore();
  }
});
