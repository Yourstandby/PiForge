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
  createFrameCipher,
  dialFabricLink,
} from "./transport.ts";
import { randomBytes } from "node:crypto";
import net, { type AddressInfo } from "node:net";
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
      assert.deepEqual(link.features, [
        "fabric.pair.v1",
        "fabric.task.v1",
        "fabric.artifact.v1",
        "fabric.continue.v1",
        "fabric.board.v1",
      ]);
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

test("逐帧加密：能解回来，重放与篡改都拒绝", () => {
  const secret = randomBytes(32);
  const a = createFrameCipher({
    sharedSecret: secret,
    localNodeId: "aaaaaaaaaaaaaaaa",
    remoteNodeId: "bbbbbbbbbbbbbbbb",
    role: "client",
  });
  const b = createFrameCipher({
    sharedSecret: secret,
    localNodeId: "bbbbbbbbbbbbbbbb",
    remoteNodeId: "aaaaaaaaaaaaaaaa",
    role: "server",
  });
  const frame = { type: "call", id: "1", method: "peer.status", params: { canary: "topsecret" } };
  const sealed = a.seal(frame);
  assert.equal(JSON.stringify(sealed).includes("peer.status"), false);
  assert.deepEqual(b.open(sealed), frame);
  // 原样重放：序号不大于上次，直接拒
  assert.throws(() => b.open(sealed), /sequence/);
  // 改 payload 一个字节：GCM 认证失败
  const tampered = a.seal({ type: "ping" });
  const bytes = Buffer.from(String(tampered.data), "base64");
  bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 0xff;
  assert.throws(() => b.open({ ...tampered, data: bytes.toString("base64") }), /authentication/);
  // 改序号：通过序号检查，但序号在 AAD 里，认证必失败
  const shifted = a.seal({ type: "ping" });
  assert.throws(() => b.open({ ...shifted, seq: Number(shifted.seq) + 5 }), /authentication/);
});

test("已配对链路：线上抓不到任何明文", async () => {
  const client = createIdentity();
  const server = createIdentity();
  const listener = await startFabricListener({
    identity: server,
    isPaired: pairOf(client.nodeId),
    onCall: async (method, params) => ({ echo: params.canary ?? null, method }),
    host: "127.0.0.1",
    port: 0,
  });
  const proxy = net.createServer((socket) => {
    const upstream = net.connect(listener.port, "127.0.0.1");
    socket.on("data", (chunk: Buffer) => seen.push(Buffer.from(chunk)));
    upstream.on("data", (chunk: Buffer) => seen.push(Buffer.from(chunk)));
    socket.pipe(upstream);
    upstream.pipe(socket);
    socket.on("error", () => upstream.destroy());
    upstream.on("error", () => socket.destroy());
  });
  const seen: Buffer[] = [];
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const address = proxy.address() as AddressInfo;
  try {
    const link = await dialFabricLink({
      identity: client,
      peer: { nodeId: server.nodeId, address: "127.0.0.1", port: address.port },
    });
    try {
      const result = (await link.call("peer.status", { canary: "PLAINTEXT-CANARY-1234" })) as {
        echo?: string;
      };
      assert.equal(result.echo, "PLAINTEXT-CANARY-1234");
    } finally {
      link.close();
    }
    const wire = Buffer.concat(seen).toString("utf8");
    assert.equal(wire.includes("PLAINTEXT-CANARY-1234"), false, "明文出现在线上了");
    assert.equal(wire.includes("peer.status"), false, "方法名出现在线上了");
    // 握手帧（nodeId / 公钥 / nonce / mac）本来就是明文：身份必须公开，内容才加密。
    assert.equal(wire.includes("\"type\":\"hello\""), true);
  } finally {
    proxy.close();
    await listener.close();
  }
});

test("对端是老版本（不声明加密）：退回明文，功能照旧", async () => {
  const client = createIdentity();
  const server = createIdentity();
  const listener = await startFabricListener({
    identity: server,
    isPaired: pairOf(client.nodeId),
    onCall: async (method, params) => ({ echo: params.canary ?? null, method }),
    host: "127.0.0.1",
    port: 0,
    crypto: false,
  });
  const proxy = net.createServer((socket) => {
    const upstream = net.connect(listener.port, "127.0.0.1");
    socket.on("data", (chunk: Buffer) => seen.push(Buffer.from(chunk)));
    upstream.on("data", (chunk: Buffer) => seen.push(Buffer.from(chunk)));
    socket.pipe(upstream);
    upstream.pipe(socket);
    socket.on("error", () => upstream.destroy());
    upstream.on("error", () => socket.destroy());
  });
  const seen: Buffer[] = [];
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const address = proxy.address() as AddressInfo;
  try {
    const link = await dialFabricLink({
      identity: client,
      peer: { nodeId: server.nodeId, address: "127.0.0.1", port: address.port },
    });
    try {
      const result = (await link.call("peer.status", { canary: "PLAINTEXT-CANARY-5678" })) as {
        echo?: string;
      };
      assert.equal(result.echo, "PLAINTEXT-CANARY-5678");
    } finally {
      link.close();
    }
    // 兼容路径必须是真的明文：否则「以为加密了」比不加密更危险。
    assert.equal(Buffer.concat(seen).toString("utf8").includes("PLAINTEXT-CANARY-5678"), true);
  } finally {
    proxy.close();
    await listener.close();
  }
});

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
