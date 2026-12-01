import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FabricService } from "./fabric-service.ts";

function tempDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "pi-fabric-pairreq-"));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("点一下确认：A 请求 -> B 面板看到同一个 6 位码 -> B 允许 -> A 自动落盘并连上", async () => {
  const a = tempDir();
  const b = tempDir();
  const svcA = new FabricService({ agentDir: a.dir, host: "127.0.0.1", port: 0, ctx: `pr-a-${process.pid}` });
  const svcB = new FabricService({ agentDir: b.dir, host: "127.0.0.1", port: 0, ctx: `pr-b-${process.pid}` });
  try {
    await svcA.start();
    await svcB.start();

    const requested = await svcA.requestPairing({
      address: "127.0.0.1",
      port: svcB.port,
      name: "机-A",
    });
    assert.equal(requested.ok, true);
    if (!requested.ok) return;
    assert.equal(requested.nodeId, svcB.nodeId);
    assert.match(requested.sas, /^\d{6}$/);

    const pendingB = svcB.pendingRequests();
    assert.equal(pendingB.inbound.length, 1);
    assert.equal(pendingB.inbound[0].nodeId, svcA.nodeId);
    assert.equal(pendingB.inbound[0].name, "机-A");
    // 两端必须显示同一个数字，否则用户核对没有意义
    assert.equal(pendingB.inbound[0].sas, requested.sas);

    // 允许之前：两端都还没有 peer 记录
    assert.deepEqual(svcA.snapshot().peers, []);
    assert.deepEqual(svcB.snapshot().peers, []);

    const confirmed = svcB.confirmPairRequest(svcA.nodeId, true, "workspace-rw+bash", "机-A");
    assert.equal(confirmed.ok, true);
    assert.equal(confirmed.peer?.grants, "workspace-rw+bash");
    assert.deepEqual(svcB.snapshot().peers.map((peer) => peer.name), ["机-A"]);

    const resolved = await svcA.resolveOutboundPairings();
    assert.deepEqual(resolved.resolved, [svcB.nodeId]);
    assert.deepEqual(resolved.denied, []);
    const peerA = svcA.snapshot().peers;
    assert.equal(peerA.length, 1);
    // A 侧记录的档位是「A 给 B 的权限」，默认只读；B 侧给 A 的档位由 B 用户决定。
    assert.equal(peerA[0].grants, "read-only");

    await waitFor(() => svcA.connectionStates()[svcB.nodeId] === "online", 5_000);
    await waitFor(() => svcB.connectionStates()[svcA.nodeId] === "online", 5_000);
    assert.deepEqual(svcA.pendingRequests().outbound, []);
  } finally {
    await svcA.stop();
    await svcB.stop();
    a.cleanup();
    b.cleanup();
  }
});

test("拒绝配对：不落任何 peer 记录，两端仍是陌生人", async () => {
  const a = tempDir();
  const b = tempDir();
  const svcA = new FabricService({ agentDir: a.dir, host: "127.0.0.1", port: 0, ctx: `pr-c-${process.pid}` });
  const svcB = new FabricService({ agentDir: b.dir, host: "127.0.0.1", port: 0, ctx: `pr-d-${process.pid}` });
  try {
    await svcA.start();
    await svcB.start();
    const requested = await svcA.requestPairing({ address: "127.0.0.1", port: svcB.port });
    assert.equal(requested.ok, true);
    if (!requested.ok) return;
    assert.equal(svcB.confirmPairRequest(svcA.nodeId, false).ok, true);
    assert.deepEqual(svcB.snapshot().peers, []);
    // 被拒后发起方立刻知道（不用等 10 分钟 TTL），请求收摊，且不落任何 peer 记录
    const probed = await svcA.resolveOutboundPairings();
    assert.deepEqual(probed.resolved, []);
    assert.deepEqual(probed.denied, [svcB.nodeId]);
    assert.equal(svcA.pendingRequests().outbound.length, 0);
    assert.deepEqual(svcA.pendingRequests().denied, [svcB.nodeId]);
    assert.deepEqual(svcA.snapshot().peers, []);
  } finally {
    await svcA.stop();
    await svcB.stop();
    a.cleanup();
    b.cleanup();
  }
});

test("未配对的连接只允许 pair.request：别的方法一律拒绝", async () => {
  const a = tempDir();
  const b = tempDir();
  const svcA = new FabricService({ agentDir: a.dir, host: "127.0.0.1", port: 0, ctx: `pr-e-${process.pid}` });
  const svcB = new FabricService({ agentDir: b.dir, host: "127.0.0.1", port: 0, ctx: `pr-f-${process.pid}` });
  try {
    await svcA.start();
    await svcB.start();
    const requested = await svcA.requestPairing({ address: "127.0.0.1", port: svcB.port });
    assert.equal(requested.ok, true);
    // 冒充「已配对」直接调 dispatch 会撞在受限会话上，任务不会落地
    const { dialFabricLink } = await import("./transport.ts");
    const link = await dialFabricLink({
      identity: svcA.identity,
      peer: { address: "127.0.0.1", port: svcB.port },
    });
    try {
      await assert.rejects(() => link.call("task.submit", { taskId: "aaaaaaaaaaaaaaaa", prompt: "x" }));
      assert.deepEqual(svcB.inbound.list(), []);
    } finally {
      link.close();
    }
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
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("有人敲门时立刻通知本机 UI（不等面板轮询）", async () => {
  const a = tempDir();
  const b = tempDir();
  const notices: { nodeId: string; name: string; sas: string }[] = [];
  const svcA = new FabricService({ agentDir: a.dir, host: "127.0.0.1", port: 0, ctx: `pn-a-${process.pid}` });
  const svcB = new FabricService({
    agentDir: b.dir,
    host: "127.0.0.1",
    port: 0,
    ctx: `pn-b-${process.pid}`,
    onPairRequestNotice: (request) =>
      notices.push({ nodeId: request.nodeId, name: request.name, sas: request.sas }),
  });
  try {
    await svcA.start();
    await svcB.start();
    const requested = await svcA.requestPairing({ address: "127.0.0.1", port: svcB.port, name: "机-A" });
    assert.equal(requested.ok, true);
    if (!requested.ok) return;
    // 同步通知：请求到达那一刻就该回调，不需要等下一次 /api/fleet 轮询
    assert.equal(notices.length, 1);
    assert.equal(notices[0].nodeId, svcA.nodeId);
    assert.equal(notices[0].name, "机-A");
    assert.equal(notices[0].sas, requested.sas);
  } finally {
    await svcA.stop();
    await svcB.stop();
    a.cleanup();
    b.cleanup();
  }
});

