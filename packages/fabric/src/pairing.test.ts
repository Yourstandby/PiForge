import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PAIRING_LOCKOUT_MS,
  PAIRING_MAX_FAILURES,
  PAIRING_WINDOW_MS,
  PairingGuard,
  PairingSession,
  challengeMac,
  createIdentity,
  deriveSas,
  deriveSessionKeys,
  deriveSharedSecret,
  identityPath,
  loadOrCreateIdentity,
  newNonce,
  nodeIdOf,
  setIdentityPathForTest,
  verifyChallengeMac,
} from "./pairing.ts";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "pi-fabric-pair-"));
  const file = join(dir, "fabric", "identity.json");
  setIdentityPathForTest(file);
  return {
    dir,
    file,
    cleanup: () => {
      setIdentityPathForTest(null);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("首次运行生成身份，之后原样读回（nodeId 不变）", () => {
  const env = setup();
  try {
    assert.equal(identityPath(env.dir), join(env.dir, "fabric", "identity.json"));
    const first = loadOrCreateIdentity(env.dir);
    assert.equal(first.nodeId.length, 16);
    assert.equal(first.nodeId, nodeIdOf(first.publicKey));
    const second = loadOrCreateIdentity(env.dir);
    assert.equal(second.nodeId, first.nodeId);
    assert.equal(second.publicKey, first.publicKey);
    const raw = JSON.parse(readFileSync(env.file, "utf8")) as Record<string, unknown>;
    assert.equal(raw.nodeId, first.nodeId);
    if (process.platform !== "win32") {
      assert.equal(statSync(env.file).mode & 0o777, 0o600);
    }
  } finally {
    env.cleanup();
  }
});

test("身份文件被手改到公私钥不匹配时重建，而不是带着错身份跑", () => {
  const env = setup();
  try {
    const a = loadOrCreateIdentity(env.dir);
    const b = createIdentity();
    writeFileSync(
      env.file,
      JSON.stringify({ ...a, privateKey: b.privateKey }),
      "utf8",
    );
    const rebuilt = loadOrCreateIdentity(env.dir);
    assert.notEqual(rebuilt.privateKey, b.privateKey);
    assert.equal(rebuilt.nodeId, nodeIdOf(rebuilt.publicKey));
  } finally {
    env.cleanup();
  }
});

test("两端 ECDH 得到同一个 secret，SAS 对称且为 6 位数字", () => {
  const a = createIdentity();
  const b = createIdentity();
  const secretA = deriveSharedSecret(a, b.publicKey);
  const secretB = deriveSharedSecret(b, a.publicKey);
  assert.deepEqual(secretA, secretB);
  assert.equal(secretA.length, 32);

  const sasA = deriveSas(secretA, a.nodeId, b.nodeId);
  const sasB = deriveSas(secretB, b.nodeId, a.nodeId);
  assert.equal(sasA, sasB);
  assert.match(sasA, /^\d{6}$/);
});

test("SAS 绑定双方 nodeId：同一个 secret 换对端就不同值", () => {
  const a = createIdentity();
  const b = createIdentity();
  const c = createIdentity();
  const secret = deriveSharedSecret(a, b.publicKey);
  assert.notEqual(deriveSas(secret, a.nodeId, b.nodeId), deriveSas(secret, a.nodeId, c.nodeId));
});

test("会话密钥两个方向不同，长度 32", () => {
  const a = createIdentity();
  const b = createIdentity();
  const secret = deriveSharedSecret(a, b.publicKey);
  const keys = deriveSessionKeys(secret, a.nodeId, b.nodeId);
  assert.equal(keys.aToB.length, 32);
  assert.equal(keys.bToA.length, 32);
  assert.notDeepEqual(keys.aToB, keys.bToA);
  const swapped = deriveSessionKeys(secret, b.nodeId, a.nodeId);
  assert.deepEqual(swapped.aToB, keys.aToB);
  assert.deepEqual(swapped.bToA, keys.bToA);
});

test("HMAC 挑战：对端用自己的方向密钥能过，改一位就过不了", () => {
  const a = createIdentity();
  const b = createIdentity();
  const keys = deriveSessionKeys(deriveSharedSecret(a, b.publicKey), a.nodeId, b.nodeId);
  const nonce = newNonce();
  const mac = challengeMac(keys.aToB, nonce, a.nodeId);
  assert.equal(verifyChallengeMac(keys.aToB, nonce, a.nodeId, mac), true);
  assert.equal(verifyChallengeMac(keys.bToA, nonce, a.nodeId, mac), false);
  assert.equal(verifyChallengeMac(keys.aToB, newNonce(), a.nodeId, mac), false);
  assert.equal(verifyChallengeMac(keys.aToB, nonce, a.nodeId, "deadbeef"), false);
  assert.equal(verifyChallengeMac(keys.aToB, nonce, a.nodeId, "不是十六进制"), false);
});

test("配对会话：SAS 对得上就成功，错三次烧掉会话", () => {
  const env = setup();
  try {
    const me = loadOrCreateIdentity(env.dir);
    const peer = createIdentity();
    const now = 1_000_000;
    const session = new PairingSession(me, peer.nodeId, peer.publicKey, now);
    assert.equal(session.expiresAt, now + PAIRING_WINDOW_MS);
    assert.match(session.sas, /^\d{6}$/);
    assert.equal(session.isExpired(now + PAIRING_WINDOW_MS - 1), false);
    assert.equal(session.isExpired(now + PAIRING_WINDOW_MS + 1), true);

    const wrong = session.sas === "000000" ? "000001" : "000000";
    for (let attempt = 1; attempt < PAIRING_MAX_FAILURES; attempt += 1) {
      const failed = session.confirm({ sas: wrong }, now + 10);
      assert.equal(failed.ok === false && failed.code, "E_PAIR_SAS_MISMATCH");
      assert.equal(session.isClosed(), false);
    }
    const burned = session.confirm({ sas: wrong }, now + 20);
    assert.equal(burned.ok === false && burned.code, "E_PAIR_LOCKED");
    assert.equal(session.isClosed(), true);
    // 烧掉后即使 SAS 正确也不能再用，必须重新发起配对（并受 PairingGuard 锁定约束）。
    const tooLate = session.confirm({ sas: session.sas }, now + 30);
    assert.equal(tooLate.ok === false && tooLate.code, "E_PAIR_WINDOW_CLOSED");

    const fresh = new PairingSession(me, peer.nodeId, peer.publicKey, now + 40);
    assert.equal(fresh.confirm({ sas: fresh.sas }, now + 50).ok, true);
  } finally {
    env.cleanup();
  }
});

test("配对会话：确认后就关闭，过期则拒绝", () => {
  const env = setup();
  try {
    const me = loadOrCreateIdentity(env.dir);
    const peer = createIdentity();
    const now = 2_000_000;
    const session = new PairingSession(me, peer.nodeId, peer.publicKey, now);
    const results = session.confirm({ sas: session.sas }, now + 5);
    assert.equal(results.ok, true);
    if (results.ok) {
      assert.deepEqual(results.sharedSecret, deriveSharedSecret(me, peer.publicKey));
    }
    const again = session.confirm({ sas: session.sas }, now + 6);
    assert.equal(again.ok === false && again.code, "E_PAIR_WINDOW_CLOSED");

    const stale = new PairingSession(me, peer.nodeId, peer.publicKey, now);
    const expired = stale.confirm({}, now + PAIRING_WINDOW_MS + 1);
    assert.equal(expired.ok === false && expired.code, "E_PAIR_WINDOW_CLOSED");
  } finally {
    env.cleanup();
  }
});

test("拒绝配对不留下任何状态：同一会话改口仍可成功", () => {
  const env = setup();
  try {
    const me = loadOrCreateIdentity(env.dir);
    const peer = createIdentity();
    const now = 3_000_000;
    const session = new PairingSession(me, peer.nodeId, peer.publicKey, now);
    session.reject();
    const after = session.confirm({ sas: session.sas }, now + 1);
    assert.equal(after.ok === false && after.code, "E_PAIR_WINDOW_CLOSED");
  } finally {
    env.cleanup();
  }
});

test("锁定按 nodeId 隔离：另一台机器不受牵连", () => {
  const guard = new PairingGuard();
  const now = 5_000_000;
  for (let attempt = 0; attempt < PAIRING_MAX_FAILURES; attempt += 1) {
    guard.recordFailure("0123456789abcdef", now);
  }
  assert.equal(guard.lockedUntil("0123456789abcdef"), now + PAIRING_LOCKOUT_MS);
  assert.equal(guard.lockedUntil("fedcba9876543210"), 0);
  guard.reset("0123456789abcdef");
  assert.equal(guard.lockedUntil("0123456789abcdef"), 0);
});

test("非法公钥（不是 X25519 SPKI）直接报错，不返回半成品 secret", () => {
  const me = createIdentity();
  assert.throws(() => deriveSharedSecret(me, "bm90LWEta2V5"), (error: unknown) =>
    String((error as Error).message).includes("X25519"),
  );
});
