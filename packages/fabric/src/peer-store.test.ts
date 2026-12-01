import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_PEERS,
  PeerStoreError,
  deletePeer,
  getPeer,
  listPeers,
  peersStorePath,
  sanitizeFeatures,
  sanitizeGrants,
  savePeer,
  setPeerStorePathForTest,
  touchPeer,
} from "./peer-store.ts";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "pi-fabric-peers-"));
  const file = join(dir, "fabric", "peers.json");
  setPeerStorePathForTest(file);
  return {
    dir,
    file,
    cleanup: () => {
      setPeerStorePathForTest(null);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const NODE_A = "0123456789abcdef";
const NODE_B = "fedcba9876543210";

function peerInput(nodeId: string, overrides: Record<string, unknown> = {}) {
  return {
    nodeId,
    name: `机-${nodeId.slice(0, 4)}`,
    address: "192.168.1.20",
    port: 7788,
    grants: "workspace-rw" as const,
    features: ["fabric.task.v1" as const],
    appVersion: "0.12.5",
    ...overrides,
  };
}

test("peer 记录落盘后原样读回", () => {
  const env = setup();
  try {
    assert.equal(peersStorePath(env.dir), join(env.dir, "fabric", "peers.json"));
    const saved = savePeer(env.dir, peerInput(NODE_A));
    assert.equal(saved.nodeId, NODE_A);
    assert.equal(saved.grants, "workspace-rw");
    assert.deepEqual(saved.features, ["fabric.task.v1"]);
    assert.ok(saved.pairedAt > 0);

    const reloaded = listPeers(env.dir);
    assert.equal(reloaded.length, 1);
    assert.equal(reloaded[0].nodeId, NODE_A);
    assert.equal(getPeer(env.dir, NODE_A)?.address, "192.168.1.20");
    assert.equal(getPeer(env.dir, NODE_B), null);
  } finally {
    env.cleanup();
  }
});

test("同一个 nodeId 重复配对是更新，不会长出第二条", () => {
  const env = setup();
  try {
    savePeer(env.dir, peerInput(NODE_A, { name: "旧名字" }));
    const updated = savePeer(env.dir, peerInput(NODE_A, { name: "新名字", grants: "read-only" }));
    assert.equal(updated.name, "新名字");
    assert.equal(updated.grants, "read-only");
    const all = listPeers(env.dir);
    assert.equal(all.length, 1);
    assert.equal(all[0].name, "新名字");
  } finally {
    env.cleanup();
  }
});

test("未知字段（未来版本 / 其他来源写的）不会被写丢", () => {
  const env = setup();
  try {
    mkdirSync(join(env.dir, "fabric"), { recursive: true });
    writeFileSync(
      env.file,
      JSON.stringify({
        schemaVersion: 1,
        futureTopLevel: { keep: true },
        peers: [
          {
            ...peerInput(NODE_A),
            pairedAt: 1000,
            createdAt: 1000,
            updatedAt: 1000,
            lastSeenAt: null,
            futurePeerField: ["keep-me"],
          },
        ],
      }),
      "utf8",
    );

    savePeer(env.dir, peerInput(NODE_A, { name: "改过名" }));
    const written = JSON.parse(readFileSync(env.file, "utf8")) as Record<string, unknown>;
    assert.deepEqual(written.futureTopLevel, { keep: true });
    assert.equal(written.schemaVersion, 1);
    const peers = written.peers as Record<string, unknown>[];
    assert.deepEqual(peers[0].futurePeerField, ["keep-me"]);
    assert.equal(peers[0].name, "改过名");
  } finally {
    env.cleanup();
  }
});

test("规模上限拦截，并给出可识别的错误码", () => {
  const env = setup();
  try {
    for (let index = 0; index < MAX_PEERS; index += 1) {
      savePeer(env.dir, peerInput(index.toString(16).padStart(16, "0")));
    }
    assert.equal(listPeers(env.dir).length, MAX_PEERS);
    assert.throws(
      () => savePeer(env.dir, peerInput(NODE_B)),
      (error: unknown) => error instanceof PeerStoreError && error.code === "E_PEER_LIMIT",
    );
  } finally {
    env.cleanup();
  }
});

test("坏记录与坏文件都不连累整份文件", () => {
  const env = setup();
  try {
    mkdirSync(join(env.dir, "fabric"), { recursive: true });
    writeFileSync(
      env.file,
      JSON.stringify({ peers: [{ ...peerInput(NODE_A) }, { nodeId: "not-hex" }, "垃圾"] }),
      "utf8",
    );
    assert.equal(listPeers(env.dir).length, 1);
    writeFileSync(env.file, "{ 这不是 JSON", "utf8");
    assert.deepEqual(listPeers(env.dir), []);
    savePeer(env.dir, peerInput(NODE_B));
    assert.equal(listPeers(env.dir).length, 1);
  } finally {
    env.cleanup();
  }
});

test("未登记的档位降到只读，未知 capability 直接忽略", () => {
  assert.equal(sanitizeGrants("workspace-rw+bash"), "workspace-rw+bash");
  assert.equal(sanitizeGrants("root"), "read-only");
  assert.equal(sanitizeGrants(undefined), "read-only");
  assert.deepEqual(sanitizeFeatures(["fabric.task.v1", "evil.feature", 42]), ["fabric.task.v1"]);
  assert.deepEqual(sanitizeFeatures(undefined), []);
});

test("nodeId 必须是 16 位十六进制，地址不接受可疑字符", () => {
  const env = setup();
  try {
    assert.throws(
      () => savePeer(env.dir, peerInput("XYZ")),
      (error: unknown) => error instanceof PeerStoreError,
    );
    assert.throws(
      () => savePeer(env.dir, peerInput(NODE_A, { address: "1.2.3.4; rm -rf /" })),
      (error: unknown) => error instanceof PeerStoreError,
    );
    assert.throws(
      () => savePeer(env.dir, peerInput(NODE_A, { port: 70000 })),
      (error: unknown) => error instanceof PeerStoreError,
    );
  } finally {
    env.cleanup();
  }
});

test("列表按最近配对排序，touch 只更新 lastSeenAt", () => {
  const env = setup();
  try {
    savePeer(env.dir, peerInput(NODE_A, { pairedAt: 1_000 }));
    savePeer(env.dir, peerInput(NODE_B, { pairedAt: 2_000 }));
    const ordered = listPeers(env.dir);
    assert.deepEqual(
      ordered.map((peer) => peer.nodeId),
      [NODE_B, NODE_A],
    );
    const touched = touchPeer(env.dir, NODE_A, 12_345);
    assert.equal(touched?.lastSeenAt, 12_345);
    assert.equal(touched?.pairedAt, 1_000);
    assert.equal(getPeer(env.dir, NODE_B)?.lastSeenAt, null);
  } finally {
    env.cleanup();
  }
});

test("取消配对后再也查不到", () => {
  const env = setup();
  try {
    savePeer(env.dir, peerInput(NODE_A));
    assert.equal(deletePeer(env.dir, NODE_A), true);
    assert.equal(deletePeer(env.dir, NODE_A), false);
    assert.equal(getPeer(env.dir, NODE_A), null);
  } finally {
    env.cleanup();
  }
});
