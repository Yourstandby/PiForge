import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FabricService } from "./fabric-service.ts";

function tempDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "pi-fabric-keepalive-"));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function pairBoth(a: FabricService, b: FabricService) {
  const first = a.pair({
    nodeId: b.nodeId,
    publicKey: b.identity.publicKey,
    name: "机-B",
    address: "127.0.0.1",
    port: b.port,
    grants: "workspace-rw+bash",
  });
  const second = b.pair({
    nodeId: a.nodeId,
    publicKey: a.identity.publicKey,
    name: "机-A",
    address: "127.0.0.1",
    port: a.port,
    grants: "workspace-rw+bash",
  });
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
}

test("配对即建常驻连接：两侧自动变成 online，不需要先派活", async () => {
  const a = tempDir();
  const b = tempDir();
  const svcA = new FabricService({ agentDir: a.dir, host: "127.0.0.1", port: 0, ctx: `ka-a-${process.pid}` });
  const svcB = new FabricService({ agentDir: b.dir, host: "127.0.0.1", port: 0, ctx: `ka-b-${process.pid}` });
  try {
    await svcA.start();
    await svcB.start();
    pairBoth(svcA, svcB);
    await waitFor(() => svcA.connectionStates()[svcB.nodeId] === "online", 5_000);
    await waitFor(() => svcB.connectionStates()[svcA.nodeId] === "online", 5_000);
  } finally {
    await svcA.stop();
    await svcB.stop();
    a.cleanup();
    b.cleanup();
  }
});

test("配对即在线：不用先派活，面板轮询就能看到 online", async () => {
  const a = tempDir();
  const b = tempDir();
  const svcA = new FabricService({ agentDir: a.dir, host: "127.0.0.1", port: 0, ctx: `ka-pa-${process.pid}` });
  const svcB = new FabricService({ agentDir: b.dir, host: "127.0.0.1", port: 0, ctx: `ka-pb-${process.pid}` });
  try {
    await svcA.start();
    await svcB.start();
    pairBoth(svcA, svcB);
    // 回归：之前 loads 只在派活时才算，peerRows 一直 false，面板显示「离线 / 4 小时前在线」。
    await waitFor(() => svcA.peerRows().every((row) => row.online), 8_000);
    await waitFor(() => svcB.peerRows().every((row) => row.online), 8_000);
    // 在线探测顺带更新「上次在线」。
    await waitFor(() => (svcA.snapshot().peers[0]?.lastSeenAt ?? 0) > 0, 8_000);
  } finally {
    await svcA.stop();
    await svcB.stop();
    a.cleanup();
    b.cleanup();
  }
});

test("真实配对流程（请求 -> 允许）：两端都 online，不会被锁成受限会话", async () => {
  const a = tempDir();
  const b = tempDir();
  const svcA = new FabricService({ agentDir: a.dir, host: "127.0.0.1", port: 0, ctx: `ka-rq-${process.pid}` });
  const svcB = new FabricService({ agentDir: b.dir, host: "127.0.0.1", port: 0, ctx: `ka-rq-${process.pid}` });
  try {
    await svcA.start();
    await svcB.start();
    const request = await svcA.requestPairing({ address: "127.0.0.1", port: svcB.port, name: "机-A" });
    assert.equal(request.ok, true);
    const inbound = svcB.pendingRequests().inbound;
    assert.equal(inbound.length, 1);
    assert.equal(svcB.confirmPairRequest(inbound[0]!.nodeId, true, "workspace-rw+bash", "机-B").ok, true);
    assert.deepEqual((await svcA.resolveOutboundPairings()).resolved, [svcB.nodeId]);

    // 回归：被连方的常驻连接是在本侧落盘之前拨出去的，曾被对端判成「未配对」的受限会话，
    // peer.status 于是永远回 online:false——表现就是配对成功后一直显示离线。
    await waitFor(() => svcA.peerRows().every((row) => row.online), 8_000);
    await waitFor(() => svcB.peerRows().every((row) => row.online), 8_000);
  } finally {
    await svcA.stop();
    await svcB.stop();
    a.cleanup();
    b.cleanup();
  }
});

test("对端下线后面板自己变离线（不会一直挂着在线）", async () => {
  const a = tempDir();
  const b = tempDir();
  const svcA = new FabricService({ agentDir: a.dir, host: "127.0.0.1", port: 0, ctx: `ka-off-a-${process.pid}` });
  const svcB = new FabricService({ agentDir: b.dir, host: "127.0.0.1", port: 0, ctx: `ka-off-b-${process.pid}` });
  try {
    await svcA.start();
    await svcB.start();
    pairBoth(svcA, svcB);
    await waitFor(() => svcA.peerRows().every((row) => row.online), 8_000);
    await svcB.stop();
    await waitFor(() => svcA.peerRows().every((row) => !row.online), 20_000);
  } finally {
    await svcA.stop();
    await svcB.stop();
    a.cleanup();
    b.cleanup();
  }
});

test("对端重启后连接自己回到 online（不手动取消就一直连）", async () => {
  const a = tempDir();
  const b = tempDir();
  const svcA = new FabricService({ agentDir: a.dir, host: "127.0.0.1", port: 0, ctx: `ka-c-${process.pid}` });
  let svcB = new FabricService({ agentDir: b.dir, host: "127.0.0.1", port: 0, ctx: `ka-d-${process.pid}` });
  try {
    await svcA.start();
    await svcB.start();
    pairBoth(svcA, svcB);
    await waitFor(() => svcA.connectionStates()[svcB.nodeId] === "online", 5_000);

    const portB = svcB.port;
    await svcB.stop();
    await waitFor(() => svcA.connectionStates()[svcB.nodeId] === "reconnecting", 10_000);

    svcB = new FabricService({
      agentDir: b.dir,
      host: "127.0.0.1",
      port: portB,
      ctx: `ka-d-${process.pid}`,
    });
    await svcB.start();
    await waitFor(() => svcA.connectionStates()[svcB.nodeId] === "online", 15_000);
  } finally {
    await svcA.stop();
    await svcB.stop();
    a.cleanup();
    b.cleanup();
  }
});

test("取消配对是唯一主动断开的路径", async () => {
  const a = tempDir();
  const b = tempDir();
  const svcA = new FabricService({ agentDir: a.dir, host: "127.0.0.1", port: 0, ctx: `ka-e-${process.pid}` });
  const svcB = new FabricService({ agentDir: b.dir, host: "127.0.0.1", port: 0, ctx: `ka-f-${process.pid}` });
  try {
    await svcA.start();
    await svcB.start();
    pairBoth(svcA, svcB);
    await waitFor(() => svcA.connectionStates()[svcB.nodeId] === "online", 5_000);

    assert.equal(svcA.unpair(svcB.nodeId), true);
    assert.equal(svcA.connectionStates()[svcB.nodeId], undefined);
    assert.deepEqual(svcA.snapshot().peers, []);
  } finally {
    await svcA.stop();
    await svcB.stop();
    a.cleanup();
    b.cleanup();
  }
});

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
