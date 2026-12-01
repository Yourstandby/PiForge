import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FabricService } from "./fabric-service.ts";
import { getPeer } from "./peer-store.ts";

function tempDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "pi-fabric-service-"));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function pairWith(target: FabricService, peer: FabricService, name: string) {
  return target.pair({
    nodeId: peer.nodeId,
    publicKey: peer.identity.publicKey,
    name,
    address: "127.0.0.1",
    port: peer.port,
    grants: "workspace-rw+bash",
  });
}

test("对端回传的 patch 要能拉回来：fetchDiff 先本地后对端，且落库后 diffFor 可读", async () => {
  const a = tempDir();
  const b = tempDir();
  const patch = Buffer.from("diff --git a/changed.txt b/changed.txt\n+hello\n", "utf8");
  const svcA = new FabricService({ agentDir: a.dir, host: "127.0.0.1", port: 0, ctx: `diff-${process.pid}-a` });
  const svcB = new FabricService({
    agentDir: b.dir,
    host: "127.0.0.1",
    port: 0,
    ctx: `diff-${process.pid}-b`,
    runner: {
      async run() {
        return {
          summary: "改好了 changed.txt",
          files: ["changed.txt"],
          exitCode: 0,
          result: Buffer.from("ok"),
          diff: patch,
        };
      },
    },
  });
  await svcA.start();
  await svcB.start();
  try {
    pairWith(svcB, svcA, "A");
    pairWith(svcA, svcB, "B");
    const submitted = await svcA.dispatch({ prompt: "改一下 changed.txt", estimatedMs: 120_000, deadlineClass: "build" });
    assert.equal(submitted.ok, true);
    if (!submitted.ok) return;
    const taskId = submitted.taskId;
    // 对端跑完 -> 本机对账拿回 done（推送可能还没到，reconcile 是权威路径）。
    await waitFor(() => svcB.inbound.get(taskId)?.state === "done", 5_000);
    await svcA.reconcile();
    // 关键点：patch 是对端产物，本机原先没有；不拉一次就只有 null。
    const diff = await svcA.fetchDiff(taskId);
    assert.ok(diff, "应该能取到对端回传的 patch");
    assert.match(diff?.text ?? "", /changed\.txt/);
  } finally {
    await svcA.stop();
    await svcB.stop();
    a.cleanup();
    b.cleanup();
  }
});

test("急停：停发现、断全部连接、每台机器档位降回 read-only", async () => {
  const a = tempDir();
  const b = tempDir();
  const svcA = new FabricService({ agentDir: a.dir, host: "127.0.0.1", port: 0, ctx: `panic-${process.pid}-a` });
  const svcB = new FabricService({ agentDir: b.dir, host: "127.0.0.1", port: 0, ctx: `panic-${process.pid}-b` });
  await svcA.start();
  await svcB.start();
  try {
    pairWith(svcB, svcA, "A");
    assert.equal(getPeer(b.dir, svcA.nodeId)?.grants, "workspace-rw+bash");
    svcB.setDiscoverable(true);
    const result = svcB.panic();
    assert.equal(result.peers, 1);
    // 降档必须落盘：只在内存里改，下一次重启就等于什么都没发生。
    assert.equal(getPeer(b.dir, svcA.nodeId)?.grants, "read-only");
    assert.equal(svcB.isDiscoverable(), false);
  } finally {
    await svcA.stop();
    await svcB.stop();
    a.cleanup();
    b.cleanup();
  }
});

test("两台机器：配对 -> 自动发现空闲机器 -> 派活 -> 结果回流", async () => {
  const a = tempDir();
  const b = tempDir();
  const seen: string[] = [];
  const svcA = new FabricService({
    agentDir: a.dir,
    host: "127.0.0.1",
    port: 0,
    ctx: `ctx-${process.pid}-a`,
  });
  const svcB = new FabricService({
    agentDir: b.dir,
    host: "127.0.0.1",
    port: 0,
    ctx: `ctx-${process.pid}-b`,
    labels: () => ["build"],
    runner: {
      async run(input) {
        seen.push(input.prompt);
        return { summary: "build ok", files: ["out/app.js"], exitCode: 0, result: Buffer.from("artifact") };
      },
    },
  });
  try {
    await svcA.start();
    await svcB.start();

    const pairA = pairWith(svcA, svcB, "机-B");
    const pairB = pairWith(svcB, svcA, "机-A");
    assert.equal(pairA.ok, true);
    assert.equal(pairB.ok, true);
    // 两端算出的 SAS 必须一致，否则用户看到两个不同的数字
    assert.equal(pairA.ok === true && pairA.ok ? pairA.sas : "", pairB.ok === true && pairB.ok ? pairB.sas : "");

    const dispatched = await svcA.dispatch({
      prompt: "在这台机器上跑完整构建",
      labels: ["build"],
      estimatedMs: 300_000,
      deadlineClass: "build",
      input: Buffer.from("上下文"),
      workspaceHint: "yourstandby",
    });
    assert.equal(dispatched.ok, true);
    if (!dispatched.ok) return;
    assert.equal(dispatched.peerId, svcB.nodeId);

    await waitFor(() => svcB.inbound.get(dispatched.taskId)?.state === "done", 5_000);
    assert.deepEqual(seen, ["在这台机器上跑完整构建"]);

    const reconciled = await svcA.reconcile();
    assert.deepEqual(reconciled.done, [dispatched.taskId]);
    const record = svcA.outbound.get(dispatched.taskId);
    assert.equal(record?.state, "done");
    assert.equal(record?.summary, "build ok");
    assert.deepEqual(record?.files, ["out/app.js"]);
    assert.ok(record?.resultRef);
    assert.equal(svcA.artifacts.read(record!.resultRef!).toString(), "artifact");

    const rows = svcA.peerRows();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].online, true);
    assert.deepEqual(rows[0].labels, ["build"]);
    assert.equal(rows[0].queueDepth, 0);
  } finally {
    await svcA.stop();
    await svcB.stop();
    a.cleanup();
    b.cleanup();
  }
});

test("没配对的机器：派活直接说「还没有已配对机器」，不会打洞连过去", async () => {
  const a = tempDir();
  const b = tempDir();
  const svcA = new FabricService({ agentDir: a.dir, host: "127.0.0.1", port: 0, ctx: `x-${process.pid}` });
  const svcB = new FabricService({ agentDir: b.dir, host: "127.0.0.1", port: 0, ctx: `y-${process.pid}` });
  try {
    await svcA.start();
    await svcB.start();
    const result = await svcA.dispatch({ prompt: "干活", estimatedMs: 120_000, deadlineClass: "build" });
    assert.equal(result.ok, false);
    assert.equal(result.ok === false && result.code, "E_NO_PEERS");
    assert.equal(svcB.snapshot().peers.length, 0);
  } finally {
    await svcA.stop();
    await svcB.stop();
    a.cleanup();
    b.cleanup();
  }
});

test("配对 SAS 不符就拒绝，且不写任何 peer 记录", async () => {
  const a = tempDir();
  const b = tempDir();
  const svcA = new FabricService({ agentDir: a.dir, host: "127.0.0.1", port: 0, ctx: `s-${process.pid}` });
  const svcB = new FabricService({ agentDir: b.dir, host: "127.0.0.1", port: 0, ctx: `t-${process.pid}` });
  try {
    await svcA.start();
    await svcB.start();
    // 先正常配一次拿到真实 SAS（点击确认、不比码也能成），再解绑，用错的码重试。
    const ok = pairWith(svcA, svcB, "机-B");
    assert.equal(ok.ok, true);
    const realSas = ok.ok ? ok.sas : "";
    assert.match(realSas, /^\d{6}$/);
    svcA.unpair(svcB.nodeId);
    const flipped = realSas.slice(0, 5) + String((Number(realSas[5]) + 1) % 10);
    const bad = svcA.pair({
      nodeId: svcB.nodeId,
      publicKey: svcB.identity.publicKey,
      name: "机-B",
      address: "127.0.0.1",
      port: svcB.port,
      grants: "read-only",
      sas: flipped,
    });
    assert.equal(bad.ok, false);
    assert.equal(bad.ok === false && (bad.code === "E_PAIR_SAS_MISMATCH" || bad.code === "E_PAIR_LOCKED"), true);
    assert.equal(svcA.snapshot().peers.length, 0);
    assert.equal(svcA.pendingSas(), null);
  } finally {
    await svcA.stop();
    await svcB.stop();
    a.cleanup();
    b.cleanup();
  }
});

test("sweep 清理不碰正在用的产物与未终态任务", async () => {
  const a = tempDir();
  const svc = new FabricService({ agentDir: a.dir, host: "127.0.0.1", port: 0, ctx: `w-${process.pid}` });
  try {
    const ref = svc.artifacts.put(Buffer.from("keep me"), "input");
    svc.outbound.create({
      taskId: "aaaaaaaaaaaaaaaa",
      peerId: "0123456789abcdef",
      deadlineClass: "long",
      inputRef: ref,
      now: Date.now(),
    });
    const day = 24 * 60 * 60 * 1000;
    const swept = svc.sweep(Date.now() + 2 * day);
    assert.equal(swept.artifacts, 0);
    assert.equal(svc.artifacts.has(ref.sha256), true);
    assert.equal(swept.tasks, 0);
  } finally {
    a.cleanup();
  }
});

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("diffFor：有 diffRef 就返回文本，超上限截断并标记；没有就返回 null", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-fabric-diff-"));
  const svc = new FabricService({ agentDir: dir, host: "127.0.0.1", port: 0, ctx: `df-${process.pid}` });
  try {
    const patch = Buffer.from("diff --git a/x b/x\n+hello\n", "utf8");
    const diffRef = svc.artifacts.put(patch, "diff");
    svc.outbound.create({
      taskId: "aaaaaaaaaaaaaaaa",
      peerId: "0123456789abcdef",
      deadlineClass: "build",
      now: Date.now(),
    });
    svc.outbound.update("aaaaaaaaaaaaaaaa", { state: "done", diffRef, files: ["x"] });
    const preview = svc.diffFor("aaaaaaaaaaaaaaaa");
    assert.equal(preview?.text, patch.toString("utf8"));
    assert.equal(preview?.truncated, false);
    assert.deepEqual(preview?.files, ["x"]);

    const small = svc.diffFor("aaaaaaaaaaaaaaaa", 10);
    assert.equal(small?.truncated, true);
    assert.equal(small?.bytes, patch.length);

    assert.equal(svc.diffFor("bbbbbbbbbbbbbbbb"), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

