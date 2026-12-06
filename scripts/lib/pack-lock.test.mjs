import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquirePackLock, cleanUnpackedOutputs, isProcessAlive, PACK_LOCK_FILENAME } from "./pack-lock.mjs";

function tempRelease(t) {
  const root = mkdtempSync(join(tmpdir(), "piforge-pack-lock-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const release = join(root, "release");
  mkdirSync(release, { recursive: true });
  return release;
}

/** 当前进程自己的 pid：一定「活着」，不用 mock 探测逻辑。 */
const LIVE_PID = process.pid;

test("acquire then release leaves no lock behind", (t) => {
  const release = tempRelease(t);
  const lock = acquirePackLock(release);
  assert.equal(lock.lockPath, join(release, PACK_LOCK_FILENAME));
  assert.ok(readdirSync(release).includes(PACK_LOCK_FILENAME));
  lock.release();
  assert.deepEqual(readdirSync(release), []);
});

test("a second build is refused while the holder is alive", (t) => {
  const release = tempRelease(t);
  const lock = acquirePackLock(release);
  t.after(() => lock.release());
  assert.throws(() => acquirePackLock(release), /已有打包进程/);
  // 被拒的那次不能把别人的锁删掉。
  assert.ok(readdirSync(release).includes(PACK_LOCK_FILENAME));
});

test("releasing twice is a no-op", (t) => {
  const lock = acquirePackLock(tempRelease(t));
  lock.release();
  assert.doesNotThrow(() => lock.release());
});

test("a lock left by a dead process is taken over", (t) => {
  const release = tempRelease(t);
  // pid 0x7FFFFFFF 不可能存在 —— 模拟「上次构建被打断/被杀」留下的锁。
  writeFileSync(join(release, PACK_LOCK_FILENAME), JSON.stringify({ pid: 2147483647, startedAt: 1 }));
  const lock = acquirePackLock(release);
  t.after(() => lock.release());
  assert.ok(readdirSync(release).includes(PACK_LOCK_FILENAME));
});

test("a garbage lock file is taken over instead of blocking forever", (t) => {
  const release = tempRelease(t);
  writeFileSync(join(release, PACK_LOCK_FILENAME), "not json");
  const lock = acquirePackLock(release, { pid: LIVE_PID });
  t.after(() => lock.release());
  assert.ok(readdirSync(release).includes(PACK_LOCK_FILENAME));
});

test("cleanUnpackedOutputs drops unpacked dirs but keeps artifacts", (t) => {
  const release = tempRelease(t);
  for (const dir of ["win-unpacked", "mac", "mac-universal", "linux-unpacked"]) {
    mkdirSync(join(release, dir), { recursive: true });
  }
  writeFileSync(join(release, "PiForge-Setup-0.12.5.exe"), "installer");
  writeFileSync(join(release, "PiForge-0.12.5-win-x64.zip"), "zip");

  const removed = cleanUnpackedOutputs(release);

  assert.deepEqual(removed.sort(), ["linux-unpacked", "mac", "mac-universal", "win-unpacked"]);
  assert.deepEqual(readdirSync(release).sort(), ["PiForge-0.12.5-win-x64.zip", "PiForge-Setup-0.12.5.exe"]);
});

test("cleanUnpackedOutputs tolerates a missing release dir", (t) => {
  const release = tempRelease(t);
  rmSync(release, { recursive: true, force: true });
  assert.deepEqual(cleanUnpackedOutputs(release), []);
});

test("isProcessAlive rejects nonsense pids", () => {
  assert.equal(isProcessAlive(0), false);
  assert.equal(isProcessAlive(-1), false);
  assert.equal(isProcessAlive(Number.NaN), false);
  assert.equal(isProcessAlive(LIVE_PID), true);
});
