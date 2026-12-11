import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireSessionLock,
  buildSessionDigest,
  digestPath,
  pidAlive,
  readSessionLock,
  releaseSessionLock,
  sessionLockPath,
  tallyPlan,
  writeSessionDigest,
} from "./session-digest.ts";
import { touchSupervisionBeacon } from "./turnend-guard.ts";

function workspace(): string {
  return mkdtempSync(join(tmpdir(), "piforge-digest-"));
}

const now = 1_700_000_000_000;

test("锁：先到先得，别人的活锁拒绝，自己的锁可重入", () => {
  const cwd = workspace();
  assert.deepEqual(acquireSessionLock(cwd, process.pid, now), { ok: true });
  assert.deepEqual(acquireSessionLock(cwd, process.pid, now + 1), { ok: true }, "同一个 pid 重入不算抢");

  const other = acquireSessionLock(cwd, process.pid + 1, now);
  assert.equal(other.ok, false);
  if (!other.ok) assert.match(other.reason, /只读/);
});

test("锁：持有进程已退出的锁可以接管（崩溃不许把工作区锁死）", () => {
  const cwd = workspace();
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  writeFileSync(sessionLockPath(cwd), "999999 " + now + "\n", "utf8");
  assert.equal(pidAlive(999999), false);
  assert.deepEqual(acquireSessionLock(cwd, process.pid, now + 5), { ok: true });
});

test("锁：只有持有者能释放", () => {
  const cwd = workspace();
  acquireSessionLock(cwd, process.pid, now);
  assert.equal(releaseSessionLock(cwd, process.pid + 1), false, "别人的锁不许顺手删");
  assert.equal(releaseSessionLock(cwd, process.pid), true);
  assert.equal(readSessionLock(cwd), null);
});

test("计划计数：只读 nodes[].status，坏了就是 null", () => {
  const cwd = workspace();
  assert.equal(tallyPlan(cwd), null);
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  writeFileSync(
    join(cwd, ".pi", "project.json"),
    JSON.stringify({ nodes: [{ status: "running" }, { status: "blocked" }, { status: "pending" }, { status: "verified" }] }),
    "utf8",
  );
  assert.deepEqual(tallyPlan(cwd), { running: 1, blocked: 1, pending: 1, verified: 1, total: 4 });
  writeFileSync(join(cwd, ".pi", "project.json"), "{坏的", "utf8");
  assert.equal(tallyPlan(cwd), null);
});

test("摘要：缺源标 ABSENT，读到的给一行汇总，并明令不要再逐个读", () => {
  const cwd = workspace();
  const digest = buildSessionDigest({ cwd, now });
  assert.match(digest.markdown, /读完这一份就够了/);
  assert.ok(digest.absent.includes(".pi/project.json"));
  assert.ok(digest.absent.includes(".pi/session.lock"));
  assert.match(digest.markdown, /ABSENT/);
  assert.equal(digest.readOnly, false);

  mkdirSync(join(cwd, ".pi"), { recursive: true });
  writeFileSync(join(cwd, ".pi", "project.json"), JSON.stringify({ nodes: [{ status: "running" }] }), "utf8");
  touchSupervisionBeacon(cwd, now - 5000);
  acquireSessionLock(cwd, process.pid, now - 60_000);
  const filled = buildSessionDigest({
    cwd,
    now,
    pid: process.pid,
    openDecisions: 2,
    statusLog: "working: 改中间件",
  });
  assert.deepEqual(filled.absent, []);
  assert.match(filled.markdown, /running 1/);
  assert.match(filled.markdown, /5s 前/);
  assert.match(filled.markdown, /未决决策：2/);
  assert.match(filled.markdown, /当前 worker 状态：working/);
});

test("摘要：状态日志从约定位置自读，未决决策拿不到就不写这一行", () => {
  const cwd = workspace();
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  writeFileSync(join(cwd, ".pi", "crew.status"), "working: 改中间件\nneeds-decision: 选 A 还是 B [key=ab]\n", "utf8");
  const digest = buildSessionDigest({ cwd, now });
  assert.match(digest.markdown, /当前 worker 状态：needs-decision/);
  /* 拿不到未决决策时整行不出现：写 ABSENT 会被读成"没有未决决策"。 */
  assert.doesNotMatch(digest.markdown, /未决决策/);

  const withCount = buildSessionDigest({ cwd, now, openDecisions: 1 });
  assert.match(withCount.markdown, /未决决策：1/);
});

test("摘要：锁在别人手里就标只读", () => {
  const cwd = workspace();
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  writeFileSync(sessionLockPath(cwd), process.pid + " " + now + "\n", "utf8");
  const digest = buildSessionDigest({ cwd, now, pid: process.pid + 1 });
  assert.equal(digest.readOnly, true);
  assert.match(digest.markdown, /本会话只读/);
});

test("摘要落盘：返回路径，内容与内存里一致", () => {
  const cwd = workspace();
  const file = writeSessionDigest({ cwd, now });
  assert.equal(file, digestPath(cwd));
  assert.equal(readFileSync(file!, "utf8"), buildSessionDigest({ cwd, now }).markdown);
});
