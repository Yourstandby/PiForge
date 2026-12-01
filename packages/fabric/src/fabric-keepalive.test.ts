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
