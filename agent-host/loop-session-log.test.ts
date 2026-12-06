import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendSessionRecord, readSession, seedFailures } from "./loop-session-log.ts";

function workspace(): string {
  return mkdtempSync(join(tmpdir(), "pi-session-"));
}

test("按任务追加并读回，尾部截断", () => {
  const dir = workspace();
  try {
    appendSessionRecord(dir, "t1", { event: "dispatch", attempt: 1, retryMode: null, feedback: ["补 README"] });
    appendSessionRecord(dir, "t1", { event: "verify", attempt: 1, ok: false, fingerprint: "fp-1", tail: "x".repeat(5000) });
    const records = readSession(dir, "t1");
    assert.equal(records.length, 2);
    assert.equal(records[0].event, "dispatch");
    assert.deepEqual(records[0].feedback, ["补 README"]);
    assert.ok((records[1].tail ?? "").length <= 2000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("跨 run 恢复失败原文（这是它存在的唯一理由）", () => {
  const dir = workspace();
  try {
    appendSessionRecord(dir, "t1", { event: "verify", attempt: 2, ok: false, fingerprint: "fp-1", tail: "断言失败：期望 2 得到 3" });
    const seeded = seedFailures(dir, ["t1", "t2"]);
    assert.equal(seeded.get("t1")?.[0].fingerprint, "fp-1");
    assert.match(seeded.get("t1")?.[0].outputTail ?? "", /期望 2/);
    assert.equal(seeded.has("t2"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("通过过的记录不算失败；没指纹的不算（判不出是不是同一个错）", () => {
  const dir = workspace();
  try {
    appendSessionRecord(dir, "t1", { event: "verify", attempt: 1, ok: true, fingerprint: "" });
    appendSessionRecord(dir, "t1", { event: "verify", attempt: 1, ok: false, fingerprint: "" });
    assert.equal(seedFailures(dir, ["t1"]).size, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("非法 taskId 不写盘", () => {
  const dir = workspace();
  try {
    appendSessionRecord(dir, "../x", { event: "dispatch", attempt: 1 });
    assert.equal(readSession(dir, "../x").length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
