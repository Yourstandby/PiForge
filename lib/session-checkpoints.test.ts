/**
 * 撤回的文件回滚：快照 → 计划 → 写回。
 *
 * 这三件事必须成立，否则「回滚文件」会变成事故：
 *   1. 快照不碰用户的 index / 工作区（拍完 git status 一字不变）；
 *   2. 快照之后新建的文件要删掉（否则工作区回不到原状）；
 *   3. 被删掉的文件要恢复回来。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyRestore,
  buildRestorePlan,
  captureSessionCheckpoint,
  findCheckpointById,
  findCheckpointForLeaf,
  parseNameStatus,
  planRestore,
  readCheckpointStore,
} from "./session-checkpoints.ts";

const storeRoot = mkdtempSync(join(tmpdir(), "piforge-ckpt-store-"));
process.env.PIFORGE_SESSION_CHECKPOINT_DIR = storeRoot;

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "piforge-ckpt-repo-"));
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.name", "test"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  writeFileSync(join(dir, "keep.ts"), "export const a = 1;\n");
  writeFileSync(join(dir, "gone.ts"), "export const b = 2;\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "base"]);
  return dir;
}

test("parseNameStatus: A = 后来才有的，其余都要写回", () => {
  const parsed = parseNameStatus("M\tsrc/a.ts\nA\tsrc/new.ts\nD\tsrc/old.ts\r\nT\tsrc/bin.ts\n");
  assert.deepEqual(parsed.restore, ["src/a.ts", "src/old.ts", "src/bin.ts"]);
  assert.deepEqual(parsed.added, ["src/new.ts"]);
});

test("buildRestorePlan: 未跟踪文件的去留只看快照里有没有", () => {
  const plan = buildRestorePlan({
    commit: "deadbeef",
    nameStatus: "M\tsrc/a.ts\n",
    untrackedNow: ["src/edited-later.ts", "src/brand-new.ts"],
    treeFiles: ["src/a.ts", "src/edited-later.ts"],
  });
  assert.deepEqual(plan.restore, ["src/a.ts", "src/edited-later.ts"]);
  assert.deepEqual(plan.remove, ["src/brand-new.ts"]);
});

test("快照 + 回滚：改过的写回、删掉的恢复、新建的删掉，index 不动", async () => {
  const repo = makeRepo();
  try {
    // 回合开始前的状态：改了 keep、还新加了一个未跟踪文件。
    writeFileSync(join(repo, "keep.ts"), "export const a = 1; // before\n");
    writeFileSync(join(repo, "scratch.ts"), "// untracked before\n");
    const statusBefore = git(repo, ["status", "--porcelain"]);
    const entry = await captureSessionCheckpoint({ sessionId: "sess-1", cwd: repo, leafId: "leaf-1" });
    assert.ok(entry, "有未提交改动时必须拍出快照");
    assert.equal(git(repo, ["status", "--porcelain"]), statusBefore, "拍快照不能改用户的 index/工作区");
    assert.equal(entry.leafId, "leaf-1");
    assert.equal(entry.dirtyFiles, 2);

    // 这一轮里模型动文件：再改 keep、删掉 gone、新建 brand-new。
    writeFileSync(join(repo, "keep.ts"), "export const a = 1; // after\n");
    rmSync(join(repo, "gone.ts"));
    writeFileSync(join(repo, "brand-new.ts"), "// created this turn\n");

    const plan = await planRestore(repo, entry.commit);
    assert.ok(plan.restore.includes("keep.ts"));
    assert.ok(plan.restore.includes("gone.ts"));
    assert.ok(plan.remove.includes("brand-new.ts"));

    await applyRestore(repo, plan);
    assert.equal(readFileSync(join(repo, "keep.ts"), "utf8"), "export const a = 1; // before\n");
    assert.equal(readFileSync(join(repo, "gone.ts"), "utf8"), "export const b = 2;\n");
    assert.equal(existsSync(join(repo, "brand-new.ts")), false);
    assert.equal(readFileSync(join(repo, "scratch.ts"), "utf8"), "// untracked before\n");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("工作区干净也拍快照：这一轮之后的改动要能撤回回 HEAD", async () => {
  const repo = makeRepo();
  try {
    const entry = await captureSessionCheckpoint({ sessionId: "sess-clean", cwd: repo, leafId: "leaf-c" });
    assert.ok(entry, "干净工作区也必须拍出快照");
    assert.equal(entry.dirtyFiles, 0);

    writeFileSync(join(repo, "keep.ts"), "// changed this turn\n");
    writeFileSync(join(repo, "created.ts"), "// created this turn\n");

    const plan = await planRestore(repo, entry.commit);
    assert.ok(plan.restore.includes("keep.ts"));
    assert.ok(plan.remove.includes("created.ts"));
    await applyRestore(repo, plan);
    assert.equal(readFileSync(join(repo, "keep.ts"), "utf8"), "export const a = 1;\n");
    assert.equal(existsSync(join(repo, "created.ts")), false);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("按 leaf 找快照：同一个 leaf 取最近一张，找不到返回 null", async () => {
  const repo = makeRepo();
  try {
    writeFileSync(join(repo, "keep.ts"), "// 1\n");
    const first = await captureSessionCheckpoint({ sessionId: "sess-find", cwd: repo, leafId: "leaf-a" });
    writeFileSync(join(repo, "keep.ts"), "// 2\n");
    const second = await captureSessionCheckpoint({ sessionId: "sess-find", cwd: repo, leafId: "leaf-a" });
    assert.ok(first && second);
    const store = readCheckpointStore("sess-find");
    assert.equal(findCheckpointForLeaf(store, "leaf-a")?.id, second.id);
    assert.equal(findCheckpointForLeaf(store, "leaf-b"), null);
    assert.equal(findCheckpointForLeaf(store, null), null);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("不是 git 仓库时安静地不拍", async () => {
  const dir = mkdtempSync(join(tmpdir(), "piforge-ckpt-nogit-"));
  try {
    writeFileSync(join(dir, "a.txt"), "x");
    assert.equal(await captureSessionCheckpoint({ sessionId: "sess-nogit", cwd: dir, leafId: null }), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("撤销回滚的快照不参与「按 leaf 找快照」，否则会顶掉回头撤回要用的那张", async () => {
  const repo = makeRepo();
  try {
    writeFileSync(join(repo, "keep.ts"), "// turn\n");
    const turn = await captureSessionCheckpoint({ sessionId: "sess-kind", cwd: repo, leafId: "leaf-k" });
    assert.ok(turn);
    const preRestore = await captureSessionCheckpoint({
      sessionId: "sess-kind",
      cwd: repo,
      leafId: "leaf-k",
      kind: "pre-restore",
      forCheckpoint: turn.commit,
    });
    assert.ok(preRestore);
    const store = readCheckpointStore("sess-kind");
    assert.equal(findCheckpointForLeaf(store, "leaf-k")?.id, turn.id);
    assert.equal(findCheckpointById(store, preRestore.id)?.kind, "pre-restore");
    assert.equal(findCheckpointById(store, "ck-nope"), null);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("回滚 → 撤销回滚：先回到回合前，再回到回滚前的现场", async () => {
  const repo = makeRepo();
  try {
    // 回合前
    writeFileSync(join(repo, "keep.ts"), "// before turn\n");
    const turn = await captureSessionCheckpoint({ sessionId: "sess-undo", cwd: repo, leafId: "leaf-u" });
    assert.ok(turn);
    // 这一轮模型把文件改了，还新建了一个
    writeFileSync(join(repo, "keep.ts"), "// after turn\n");
    writeFileSync(join(repo, "new.ts"), "// created\n");

    // 回滚前先拍一张「现场」——路由里就是这么做的
    const preRestore = await captureSessionCheckpoint({
      sessionId: "sess-undo",
      cwd: repo,
      leafId: "leaf-u",
      kind: "pre-restore",
      forCheckpoint: turn.commit,
    });
    assert.ok(preRestore);

    await applyRestore(repo, await planRestore(repo, turn.commit));
    assert.equal(readFileSync(join(repo, "keep.ts"), "utf8"), "// before turn\n");
    assert.equal(existsSync(join(repo, "new.ts")), false);

    // 撤销回滚：回到回滚之前（模型改完的那个状态）
    await applyRestore(repo, await planRestore(repo, preRestore.commit));
    assert.equal(readFileSync(join(repo, "keep.ts"), "utf8"), "// after turn\n");
    assert.equal(readFileSync(join(repo, "new.ts"), "utf8"), "// created\n");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});


