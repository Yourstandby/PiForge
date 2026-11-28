import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  REF_PREFIX,
  createBranches,
  createCheckpoint,
  listCheckpoints,
  scrubGitEnv,
  showCheckpoint,
} from "./session-checkpoint.mjs";

// 从 git 钩子里跑时，父进程带着 GIT_DIR / GIT_INDEX_FILE（指向主仓库）。
// 这里直接复用生产代码的 scrubGitEnv：既让测试在钩子环境下能跑，也顺带覆盖这个修复。
function git(cwd, args) {
  const result = spawnSync("git", args, { cwd, env: scrubGitEnv(process.env), encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")} 失败：${result.stderr}`);
  // 不能 trim：porcelain 的 " M path" 前导空格是状态位，吃掉就变成"已暂存"。
  return result.stdout.replace(/\s+$/, "");
}

function makeRepo() {
  const dir = mkdtempSync(path.join(tmpdir(), "piforge-ckpt-test-"));
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.name", "Test"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  writeFileSync(path.join(dir, "tracked.txt"), "one\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "init"]);
  return dir;
}

function cleanup(dir) {
  rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
}

test("scrubGitEnv 剥掉钩子注入的 GIT_*（否则会操作到错的仓库）", () => {
  const env = scrubGitEnv({
    GIT_DIR: "/repo/.git",
    GIT_INDEX_FILE: "/repo/.git/index",
    GIT_WORK_TREE: "/repo",
    GIT_COMMON_DIR: "/repo/.git",
    PATH: "/bin",
  });
  assert.deepEqual(env, { PATH: "/bin" });
  const kept = scrubGitEnv({ GIT_INDEX_FILE: "/tmp/x" }, { keepIndexFile: true });
  assert.equal(kept.GIT_INDEX_FILE, "/tmp/x");
});

test("create 固定已跟踪改动 + 未跟踪文件，且不动用户工作区/index", () => {
  const repo = makeRepo();
  try {
    writeFileSync(path.join(repo, "tracked.txt"), "two\n");
    writeFileSync(path.join(repo, "untracked.txt"), "new file\n");
    const manifest = createCheckpoint({ cwd: repo, label: "try three options" });

    assert.equal(git(repo, ["rev-parse", `${REF_PREFIX}${manifest.id}`]), manifest.commit);
    const files = git(repo, ["ls-tree", "-r", "--name-only", manifest.commit]).split("\n").filter(Boolean);
    assert.deepEqual(files.sort(), ["tracked.txt", "untracked.txt"]);

    const status = git(repo, ["status", "--porcelain"]);
    assert.match(status, /^ M tracked\.txt$/m);
    assert.match(status, /^\?\? untracked\.txt$/m);

    assert.ok(existsSync(path.join(repo, ".piforge", "checkpoints", `${manifest.id}.json`)));
    assert.equal(manifest.sessionFile, "");
    assert.match(manifest.label, /try three options/);
  } finally {
    cleanup(repo);
  }
});

test("list / show 都能读回来，且 show 给出到 HEAD 的 diff", () => {
  const repo = makeRepo();
  try {
    const first = createCheckpoint({ cwd: repo, label: "a" });
    const second = createCheckpoint({ cwd: repo, label: "b" });
    assert.deepEqual(
      listCheckpoints(repo).map((row) => row.id),
      [first.id, second.id],
    );
    const shown = showCheckpoint(first.id, repo);
    assert.equal(shown.manifest.id, first.id);
    assert.equal(typeof shown.stat, "string");
  } finally {
    cleanup(repo);
  }
});

test("branch 从 checkpoint 派生独立 worktree，主工作区与 HEAD 不受影响", () => {
  const repo = makeRepo();
  try {
    const headBefore = git(repo, ["rev-parse", "HEAD"]);
    const branchBefore = git(repo, ["rev-parse", "--abbrev-ref", "HEAD"]);
    writeFileSync(path.join(repo, "untracked.txt"), "only in checkpoint\n");
    const manifest = createCheckpoint({ cwd: repo, label: "branch me" });
    const { created } = createBranches({ id: manifest.id, names: ["try-1", "try-2"], cwd: repo });
    assert.equal(created.length, 2);
    for (const row of created) {
      assert.ok(existsSync(row.worktree), `worktree 不存在：${row.worktree}`);
      // Windows 上 core.autocrlf 会把 checkout 出来的换行改成 CRLF，比较前归一。
      const content = readFileSync(path.join(row.worktree, "untracked.txt"), "utf8").replace(/\r\n/g, "\n");
      assert.equal(content, "only in checkpoint\n");
    }
    assert.equal(git(repo, ["rev-parse", "HEAD"]), headBefore);
    assert.equal(git(repo, ["rev-parse", "--abbrev-ref", "HEAD"]), branchBefore);
    const branches = git(repo, ["branch", "--list", "piforge/ckpt/*"]).split("\n").filter(Boolean);
    assert.equal(branches.length, 2);
  } finally {
    cleanup(repo);
  }
});
