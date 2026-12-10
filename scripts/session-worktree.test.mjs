/**
 * 锁住 session-worktree 的判据：seat 名、目录推导、worktree list 解析、删树三态。
 * 这些都是纯函数 —— 真建树要动磁盘，这里不碰。
 */
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { branchForSeat, cleanupVerdict, decideRemove, parseSeat, parseWorktreeList, worktreeDir } from "./session-worktree.mjs";

test("seat 名非法直接拒绝：它是分支名、目录名、BUILD_TAG 的三重身份", () => {
  assert.equal(parseSeat("ui"), "ui");
  assert.equal(parseSeat(" seat-1 "), "seat-1");
  for (const bad of ["", "ui/1", "ui 1", "../x", "a".repeat(33), "-lead"]) {
    assert.throws(() => parseSeat(bad), /seat 非法/, "应当拒绝：" + JSON.stringify(bad));
  }
});

test("工作树与主仓同级，不放在主仓里面", () => {
  const repo = path.resolve("/work/PiForge");
  assert.equal(worktreeDir(repo, "ui"), path.resolve("/work/PiForge-ui"));
  assert.equal(branchForSeat("ui"), "work/ui");
});

test("worktree list --porcelain 解析：主仓 / 链接树 / detached 三种都要认", () => {
  const raw = [
    "worktree /work/PiForge",
    "HEAD abc123",
    "branch refs/heads/main",
    "",
    "worktree /work/PiForge-ui",
    "HEAD def456",
    "branch refs/heads/work/ui",
    "",
    "worktree /tmp/detached",
    "HEAD 789abc",
    "detached",
  ].join("\n");
  const rows = parseWorktreeList(raw);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map((r) => r.branch), ["main", "work/ui", ""]);
  assert.equal(rows[2].detached, true);
  assert.equal(rows[1].path, "/work/PiForge-ui");
});

test("回收判据：git 说成功不算，磁盘上真没了才算（junction 会让它假成功）", () => {
  assert.equal(cleanupVerdict({ removed: true, stillExists: false }).ok, true);
  assert.equal(cleanupVerdict({ removed: false, stillExists: false }).ok, true);
  const fake = cleanupVerdict({ removed: true, stillExists: true });
  assert.equal(fake.ok, false);
  assert.match(fake.reason, /junction/, "要说清是链接拦住了删除，否则人只会重跑一次");
});

test("删树：脏或未合并默认拒绝，--force 才放行（不做隐式强删）", () => {
  assert.equal(decideRemove({ dirty: true, force: false, branchMerged: true, seat: "ui" }).ok, false);
  assert.match(decideRemove({ dirty: true, force: false, branchMerged: true, seat: "ui" }).reason, /不干净/);
  assert.equal(decideRemove({ dirty: false, force: false, branchMerged: false, seat: "ui" }).ok, false);
  assert.equal(decideRemove({ dirty: false, force: false, branchMerged: true, seat: "ui" }).ok, true);
  assert.equal(decideRemove({ dirty: true, force: true, branchMerged: false, seat: "ui" }).ok, true);
});
