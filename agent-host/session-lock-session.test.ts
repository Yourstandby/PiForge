/**
 * 会话锁的会话粒度判据 —— 「同一个 Host 里的两个会话不许互相放行」。
 *
 * 只比 pid 的老判据在单进程多会话下是失效的：两个会话 pid 一样，于是谁都认为
 * 锁是自己的，派活照派、文件互相覆盖。这里钉住三件事：判据只有一份
 * （sessionLockBlock）、老式两列锁文件仍然合法、抢锁时同 pid 换会话不许静默覆盖。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireSessionLock, readSessionLock, releaseSessionLock, sessionLockPath } from "./session-digest.ts";
import { sessionLockBlock } from "../lib/collab/session-health.ts";

function workspace(): string {
  return mkdtempSync(join(tmpdir(), "piforge-lock-session-"));
}

const now = 1_700_000_000_000;

test("sessionLockBlock：同 pid 不同 sessionId 要拦", () => {
  const block = sessionLockBlock(
    { pid: 4242, at: now, sessionId: "session-a" },
    { pid: 4242, sessionId: "session-b", holderAlive: true },
  );
  assert.notEqual(block, null);
  assert.match(String(block), /另一个会话/);
});

test("sessionLockBlock：同 pid 同 sessionId 放行", () => {
  const block = sessionLockBlock(
    { pid: 4242, at: now, sessionId: "session-a" },
    { pid: 4242, sessionId: "session-a", holderAlive: true },
  );
  assert.equal(block, null);
});

test("sessionLockBlock：老式两列锁（无 sessionId）+ 同 pid 仍然放行", () => {
  /* 向后兼容是硬要求：老锁文件没有第三列，一改就立刻误报只读。 */
  assert.equal(sessionLockBlock({ pid: 4242, at: now, sessionId: null }, { pid: 4242, holderAlive: true }), null);
  assert.equal(
    sessionLockBlock({ pid: 4242, at: now }, { pid: 4242, sessionId: "session-b", holderAlive: true }),
    null,
  );
});

test("sessionLockBlock：没锁 / 持有进程已死都放行", () => {
  assert.equal(sessionLockBlock(null, { pid: process.pid, sessionId: "s", holderAlive: false }), null);
  assert.equal(
    sessionLockBlock({ pid: 999999, at: now, sessionId: "dead" }, { pid: process.pid, sessionId: "s", holderAlive: false }),
    null,
  );
});

test("sessionLockBlock：别人的活锁照旧拦", () => {
  const block = sessionLockBlock(
    { pid: 999999, at: now, sessionId: "other" },
    { pid: process.pid, sessionId: "s", holderAlive: true },
  );
  assert.notEqual(block, null);
});

test("acquireSessionLock：同 pid 换一个 sessionId 不许静默覆盖", () => {
  const cwd = workspace();
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  assert.deepEqual(acquireSessionLock(cwd, process.pid, now, "session-a"), { ok: true });

  const again = acquireSessionLock(cwd, process.pid, now + 100, "session-b");
  assert.equal(again.ok, false);
  if (!again.ok) {
    assert.equal(again.reason, "同进程另一个会话持着工作区锁");
    assert.equal(again.holder.sessionId, "session-a");
  }
  /* 锁文件没被改写成 session-b：拒绝就得是**没有副作用**的拒绝。 */
  assert.equal(readSessionLock(cwd)?.sessionId, "session-a");
  assert.match(readFileSync(sessionLockPath(cwd), "utf8"), /session-a/);
});

test("acquireSessionLock：同一个 sessionId 重入算续约", () => {
  const cwd = workspace();
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  assert.deepEqual(acquireSessionLock(cwd, process.pid, now, "session-a"), { ok: true });
  assert.deepEqual(acquireSessionLock(cwd, process.pid, now + 500, "session-a"), { ok: true });
});

test("readSessionLock：三列写、三列读；老式两列文件的 sessionId 是 null", () => {
  const cwd = workspace();
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  writeFileSync(sessionLockPath(cwd), process.pid + " " + now + " session-a\n", "utf8");
  assert.deepEqual(readSessionLock(cwd), { pid: process.pid, at: now, sessionId: "session-a" });

  writeFileSync(sessionLockPath(cwd), process.pid + " " + now + "\n", "utf8");
  assert.deepEqual(readSessionLock(cwd), { pid: process.pid, at: now, sessionId: null });
});

test("同 pid 的另一个会话收尾不许释放别家的锁", () => {
  const cwd = workspace();
  assert.equal(acquireSessionLock(cwd, process.pid, now, "session-a").ok, true);

  /* 只比 pid 时这里会把 A 的锁删掉：A 还在跑却已经「没锁」，之后谁都能静默接管。 */
  assert.equal(releaseSessionLock(cwd, process.pid, "session-b"), false);
  assert.equal(readSessionLock(cwd)?.sessionId, "session-a");

  assert.equal(releaseSessionLock(cwd, process.pid, "session-a"), true);
  assert.equal(readSessionLock(cwd), null);
});
