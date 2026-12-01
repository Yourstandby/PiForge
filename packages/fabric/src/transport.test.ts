import test from "node:test";
import assert from "node:assert/strict";
import {
  DISC_PORT_BASE,
  DISC_SPAN,
  discoverPeer,
  discoveryPort,
  fnv1a,
  startResponder,
} from "./discovery.ts";
import {
  FabricPeerConnection,
  FabricTransportError,
  dialFabricLink,
} from "./transport.ts";
import { connect as netConnect } from "node:net";
import { createIdentity, type FabricIdentity } from "./pairing.ts";
import { startFabricListener } from "./fabric-server.ts";

function pairOf(nodeId: string) {
  return (_wanted: string) => _wanted === nodeId;
}

async function withLink(
  run: (ctx: {
    client: FabricIdentity;
    server: FabricIdentity;
    port: number;
    close: () => Promise<void>;
    calls: string[];
  }) => Promise<void>,
): Promise<void> {
  const client = createIdentity();
  const server = createIdentity();
  const calls: string[] = [];
  const listener = await startFabricListener({
    identity: server,
    isPaired: pairOf(client.nodeId),
    onCall: async (method, params) => {
      calls.push(method);
      return { echo: params.value ?? null, method };
    },
    host: "127.0.0.1",
    port: 0,
  });
  try {
    await run({
      client,
      server,
      port: listener.port,
      close: () => listener.close(),
      calls,
    });
  } finally {
    await listener.close();
  }
}

test("已配对两端握手成功，请求-应答走通，能力取交集", async () => {
  await withLink(async (ctx) => {
    const link = await dialFabricLink({
      identity: ctx.client,
      peer: { nodeId: ctx.server.nodeId, address: "127.0.0.1", port: ctx.port },
    });
    try {
      assert.equal(link.nodeId, ctx.server.nodeId);
      assert.deepEqual(link.features, ["fabric.pair.v1", "fabric.task.v1", "fabric.artifact.v1"]);
      const result = (await link.call("task.echo", { value: "hello" })) as Record<string, unknown>;
      assert.deepEqual(result, { echo: "hello", method: "task.echo" });
      assert.deepEqual(ctx.calls, ["task.echo"]);
    } finally {
      link.close();
    }
  });
});

test("未配对的 nodeId 在握手阶段被拒绝，方法分发一条都没进入", async () => {
  await withLink(async (ctx) => {
    const stranger = createIdentity();
    await assert.rejects(
      () =>
        dialFabricLink({
          identity: stranger,
          peer: { nodeId: ctx.server.nodeId, address: "127.0.0.1", port: ctx.port },
        }),
      (error: unknown) => error instanceof FabricTransportError && error.code === "E_PEER_UNKNOWN",
    );
    assert.deepEqual(ctx.calls, []);
  });
});

test("服务端身份与配对记录不符时客户端拒绝（防中间人顶替）", async () => {
  await withLink(async (ctx) => {
    const impostor = createIdentity();
    await assert.rejects(
      () =>
        dialFabricLink({
          identity: ctx.client,
          peer: { nodeId: impostor.nodeId, address: "127.0.0.1", port: ctx.port },
        }),
      (error: unknown) => error instanceof FabricTransportError,
    );
  });
});

test("服务端不可达报 E_PEER_OFFLINE，不会挂死", async () => {
  const client = createIdentity();
  await assert.rejects(
    () =>
      dialFabricLink({
        identity: client,
        peer: { nodeId: "0123456789abcdef", address: "127.0.0.1", port: 1 },
        timeoutMs: 500,
      }),
    (error: unknown) => error instanceof FabricTransportError && error.code === "E_PEER_OFFLINE",
  );
});

test("断线自动重连：起停服务端，状态回到 online，不放弃也不重复堆连接", async () => {
  const client = createIdentity();
  const server = createIdentity();
  const states: string[] = [];
  let listener = await startFabricListener({
    identity: server,
    isPaired: pairOf(client.nodeId),
    onCall: async () => "ok",
    host: "127.0.0.1",
    port: 0,
  });
  const port = listener.port;
  const connection = new FabricPeerConnection({
    identity: client,
    peer: { nodeId: server.nodeId, address: "127.0.0.1", port },
    baseMs: 50,
    maxMs: 100,
  });
  connection.onStateChange((state) => states.push(state));
  try {
    connection.start();
    await waitFor(() => connection.state === "online", 3_000);
    assert.equal(await connection.call("task.echo"), "ok");

    await listener.close();
    await waitFor(() => connection.state === "reconnecting", 5_000);

    listener = await startFabricListener({
      identity: server,
      isPaired: pairOf(client.nodeId),
      onCall: async () => "back",
      host: "127.0.0.1",
      port,
    });
    await waitFor(() => connection.state === "online", 8_000);
    assert.equal(await connection.call("task.echo"), "back");
    assert.ok(states.includes("reconnecting"));
  } finally {
    connection.stop();
    await listener.close();
    assert.equal(connection.state, "manual-off");
  }
});

test("stop() 之后不再重连（手动取消是唯一停止方式）", async () => {
  const client = createIdentity();
  const connection = new FabricPeerConnection({
    identity: client,
    peer: { nodeId: "0123456789abcdef", address: "127.0.0.1", port: 1 },
    baseMs: 30,
    maxMs: 60,
  });
  connection.start();
  await waitFor(() => connection.state === "reconnecting", 3_000);
  connection.stop();
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(connection.state, "manual-off");
});

test("发现：探测端口按节点名散列，应答后拿到 host:port", async () => {
  assert.equal(fnv1a("A"), fnv1a("A"));
  assert.notEqual(fnv1a("A"), fnv1a("B"));
  const port = discoveryPort("B");
  assert.ok(port >= DISC_PORT_BASE && port < DISC_PORT_BASE + DISC_SPAN);

  const name = `probe-${process.pid}`;
  const base = 8_100 + (process.pid % 300);
  const responder = await startResponder({ nodeName: name, tcpPort: 7_788, ctx: "t", base });
  try {
    const found = await discoverPeer({ wantNode: name, ctx: "t", base, timeoutMs: 1_500 });
    assert.equal(found, "127.0.0.1:7788");
    const wrongCtx = await discoverPeer({ wantNode: name, ctx: "other", base, timeoutMs: 300 });
    assert.equal(wrongCtx, null);
  } finally {
    await responder.close();
  }
});

test("握手带协议版本：对端版本超出区间时明确拒绝并说清原因", async () => {
  const client = createIdentity();
  // 端口固定 0（临时端口）：本机跑着 PiForge 时 7788 会被占，测试不该跟它抢。
  const listener = await startFabricListener({
    identity: createIdentity(),
    isPaired: () => true,
    onCall: async () => ({}),
    port: 0,
  });
  const frames: Record<string, unknown>[] = [];
  const socket = netConnect(listener.port, "127.0.0.1");
  socket.setEncoding("utf8");
  let buffer = "";
  socket.on("data", (chunk: string) => {
    buffer += chunk;
    for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (line.trim()) frames.push(JSON.parse(line) as Record<string, unknown>);
    }
  });
  try {
    await new Promise<void>((resolve) => socket.on("connect", () => resolve()));
    socket.write(
      `${JSON.stringify({
        type: "hello",
        nodeId: client.nodeId,
        publicKey: client.publicKey,
        nonce: Buffer.alloc(32, 1).toString("base64"),
        protocolVersion: 99,
        appVersion: "9.9.9",
        features: [],
      })}\n`,
    );
    await waitFor(() => frames.some((frame) => frame.type === "hello_error"), 2_000);
  } finally {
    socket.destroy();
    await listener.close();
  }
  const error = frames.find((frame) => frame.type === "hello_error");
  assert.equal(error?.code, "E_PROTOCOL_VERSION");
  assert.match(String(error?.message), /v99/);
});

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
