import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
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

/** 模拟 Windows 上「exe 正被运行中的进程映射」导致的 EPERM。 */
function lockError() {
  const error = new Error("EPERM: operation not permitted, rm");
  error.code = "EPERM";
  return error;
}

test("cleanUnpackedOutputs retries a transient lock before giving up", (t) => {
  const release = tempRelease(t);
  mkdirSync(join(release, "win-unpacked"), { recursive: true });
  let attempts = 0;

  const removed = cleanUnpackedOutputs(release, {
    retryDelaysMs: [0, 0, 0],
    remove: (dir) => {
      attempts += 1;
      // 前两次删不掉（杀软/Explorer 短暂占用），第三次放行。
      if (attempts < 3) throw lockError();
      rmSync(dir, { recursive: true, force: true });
    },
  });

  assert.equal(attempts, 3);
  assert.deepEqual(removed, ["win-unpacked"]);
  assert.deepEqual(readdirSync(release), []);
});

test("cleanUnpackedOutputs renames a locked dir instead of failing the build", (t) => {
  const release = tempRelease(t);
  mkdirSync(join(release, "win-unpacked"), { recursive: true });
  writeFileSync(join(release, "win-unpacked", "PiForge.exe"), "binary");
  const logs = [];

  const removed = cleanUnpackedOutputs(release, {
    retryDelaysMs: [0],
    log: (message) => logs.push(message),
    remove: () => {
      throw lockError();
    },
    // 真 Windows 上改名不受文件占用影响，这里用真改名验证走的是这条路。
    rename: (from, to) => renameSync(from, to),
  });

  assert.deepEqual(removed, ["win-unpacked"]);
  const leftovers = readdirSync(release);
  assert.equal(leftovers.length, 1);
  assert.match(leftovers[0], /^win-unpacked\.stale-\d+-\d+$/);
  assert.ok(logs.some((line) => line.includes("已改名")));
});

test("cleanUnpackedOutputs names the blocking pids when even rename fails", (t) => {
  const release = tempRelease(t);
  mkdirSync(join(release, "win-unpacked"), { recursive: true });

  assert.throws(
    () =>
      cleanUnpackedOutputs(release, {
        retryDelaysMs: [0],
        remove: () => {
          throw lockError();
        },
        rename: () => {
          throw lockError();
        },
        findBlockers: () => [{ pid: 4242, path: join(release, "win-unpacked", "PiForge.exe") }],
      }),
    (error) => {
      assert.match(error.message, /pid 4242/);
      assert.match(error.message, /关掉正在运行的 PiForge/);
      return true;
    },
  );
  // 报错时不能把目录弄丢半个 —— 原目录还在。
  assert.deepEqual(readdirSync(release), ["win-unpacked"]);
});

test("PIFORGE_PACK_KILL_BLOCKERS=1 clears the lock and finishes the clean", (t) => {
  const release = tempRelease(t);
  mkdirSync(join(release, "win-unpacked"), { recursive: true });
  const previous = process.env.PIFORGE_PACK_KILL_BLOCKERS;
  process.env.PIFORGE_PACK_KILL_BLOCKERS = "1";
  t.after(() => {
    if (previous === undefined) delete process.env.PIFORGE_PACK_KILL_BLOCKERS;
    else process.env.PIFORGE_PACK_KILL_BLOCKERS = previous;
  });

  let killed = 0;
  const removed = cleanUnpackedOutputs(release, {
    retryDelaysMs: [0],
    remove: (dir) => {
      // 进程还活着就删不掉，模拟真实 Windows 行为。
      if (killed === 0) throw lockError();
      rmSync(dir, { recursive: true, force: true });
    },
    rename: () => {
      throw lockError();
    },
    findBlockers: () => [{ pid: 4242, path: join(release, "win-unpacked", "PiForge.exe") }],
    killProcesses: (processes) => {
      killed += processes.length;
    },
  });

  assert.equal(killed, 1);
  assert.deepEqual(removed, ["win-unpacked"]);
  assert.deepEqual(readdirSync(release), []);
});

test("cleanUnpackedOutputs rethrows non-lock errors untouched", (t) => {
  const release = tempRelease(t);
  mkdirSync(join(release, "win-unpacked"), { recursive: true });
  const fatal = Object.assign(new Error("ENOTDIR: not a directory"), { code: "ENOTDIR" });

  assert.throws(
    () =>
      cleanUnpackedOutputs(release, {
        retryDelaysMs: [0],
        remove: () => {
          throw fatal;
        },
      }),
    /ENOTDIR/,
  );
});

test("isProcessAlive rejects nonsense pids", () => {
  assert.equal(isProcessAlive(0), false);
  assert.equal(isProcessAlive(-1), false);
  assert.equal(isProcessAlive(Number.NaN), false);
  assert.equal(isProcessAlive(LIVE_PID), true);
});
