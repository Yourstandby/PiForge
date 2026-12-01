import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ARTIFACT_MAX_OBJECT_BYTES, ArtifactError, ArtifactStore, isArtifactRef } from "./artifacts.ts";

function setup(options: { maxBytes?: number; maxObjects?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pi-fabric-artifacts-"));
  const store = new ArtifactStore(dir, options);
  return {
    dir,
    store,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test("put 幂等：同样内容只有一个对象，引用带 sha256 与长度", () => {
  const env = setup();
  try {
    const a = env.store.put(Buffer.from("hello fabric"), "input");
    const b = env.store.put(Buffer.from("hello fabric"), "input");
    assert.equal(a.sha256, b.sha256);
    assert.equal(a.len, 12);
    assert.equal(a.kind, "input");
    assert.equal(env.store.stats().objects, 1);
    assert.equal(isArtifactRef(a), true);
  } finally {
    env.cleanup();
  }
});

test("读回校验：内容对得上才返回，被改过或截断报 CORRUPT", () => {
  const env = setup();
  try {
    const ref = env.store.put(Buffer.from("payload"), "result");
    assert.equal(env.store.read(ref).toString(), "payload");
    const bad = { ...ref, len: ref.len + 1 };
    assert.throws(
      () => env.store.read(bad),
      (error: unknown) => error instanceof ArtifactError && error.code === "E_ARTIFACT_CORRUPT",
    );
    const missing = { ...ref, sha256: "0".repeat(64) };
    assert.throws(
      () => env.store.read(missing),
      (error: unknown) => error instanceof ArtifactError && error.code === "E_ARTIFACT_MISSING",
    );
  } finally {
    env.cleanup();
  }
});

test("坏引用直接拒绝，不会去拼一个越权路径", () => {
  const env = setup();
  try {
    assert.throws(
      () => env.store.read({ sha256: "../../etc/passwd", len: 1, kind: "log" } as never),
      (error: unknown) => error instanceof ArtifactError && error.code === "E_INVALID_PARAMS",
    );
    assert.throws(
      () => env.store.read({ sha256: "a".repeat(64), len: ARTIFACT_MAX_OBJECT_BYTES + 1, kind: "log" }),
      (error: unknown) => error instanceof ArtifactError && error.code === "E_ARTIFACT_TOO_LARGE",
    );
  } finally {
    env.cleanup();
  }
});

test("LRU 淘汰按容量执行：先删最久没被读过的", () => {
  const env = setup({ maxBytes: 24, maxObjects: 10 });
  try {
    const first = env.store.put(Buffer.alloc(10, 1));
    const second = env.store.put(Buffer.alloc(10, 2));
    const third = env.store.put(Buffer.alloc(10, 3));
    assert.equal(env.store.stats().objects, 2);
    assert.equal(env.store.has(second.sha256), true);
    assert.equal(env.store.has(third.sha256), true);
    assert.equal(env.store.has(first.sha256), false);
  } finally {
    env.cleanup();
  }
});

test("条数上限同样生效", () => {
  const env = setup({ maxBytes: 1_000_000, maxObjects: 2 });
  try {
    env.store.put(Buffer.from("a"));
    env.store.put(Buffer.from("b"));
    env.store.put(Buffer.from("c"));
    assert.equal(env.store.stats().objects, 2);
  } finally {
    env.cleanup();
  }
});

test("TTL：被引用的留一周，无主的留一天", () => {
  const env = setup();
  try {
    const owned = env.store.put(Buffer.from("owned"), "result");
    const orphan = env.store.put(Buffer.from("orphan"), "log");
    const day = 24 * 60 * 60 * 1000;
    const twoDaysLater = Date.now() + 2 * day;
    const result = env.store.sweep([owned.sha256], twoDaysLater);
    assert.equal(result.removed, 1);
    assert.equal(env.store.has(orphan.sha256), false);
    assert.equal(env.store.has(owned.sha256), true);
    const afterWeek = Date.now() + 8 * day;
    env.store.sweep([owned.sha256], afterWeek);
    assert.equal(env.store.has(owned.sha256), false);
  } finally {
    env.cleanup();
  }
});
