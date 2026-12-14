import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SUBAGENT_WORKTREE_ROOT_ENV,
  closeChildWorkspace,
  openChildWorkspace,
} from "./subagent-worktree.ts";

/** 每个用例一个唯一 id：worktree 目录名由 id 决定，固定 id 会撞上一次运行残留的目录。 */
const uniqueId = (): string => "subagent-test-" + randomUUID().slice(0, 8);

/**
 * 本次用例专用的工作树根目录。
 *
 * 必须隔离：`node --test` 会并行跑 agent-host 下别的测试文件，它们也在默认根目录
 * （~/.pi/orchestrator-worktrees）下建树/回收。共用根目录时对方的回收会把我们的树摘掉，
 * 表现成 `git add -A` 报 `.git/index.lock: No such file or directory`（只在 precommit 里复现）。
 */
function isolateWorktreeRoot(): { dir: string; restore: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "pi-wt-root-"));
  const previous = process.env[SUBAGENT_WORKTREE_ROOT_ENV];
  process.env[SUBAGENT_WORKTREE_ROOT_ENV] = dir;
  return {
    dir,
    restore: () => {
      if (previous === undefined) delete process.env[SUBAGENT_WORKTREE_ROOT_ENV];
      else process.env[SUBAGENT_WORKTREE_ROOT_ENV] = previous;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

// 钩子里跑测试时父进程带着 GIT_DIR 等变量（指向主仓库），子进程会误提交进去。
const gitEnv = (): NodeJS.ProcessEnv => {
  const env = { ...process.env };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_PREFIX", "GIT_NAMESPACE"]) delete env[key];
  return env;
};

const run = (cwd: string, args: string[]): string =>
  execFileSync("git", args, { cwd, env: gitEnv(), encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });

function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-wt-"));
  run(dir, ["init", "-q"]);
  run(dir, ["config", "user.email", "subagent-test@example.invalid"]);
  run(dir, ["config", "user.name", "subagent-test"]);
  writeFileSync(join(dir, "a.txt"), "one\n");
  run(dir, ["add", "."]);
  run(dir, ["commit", "-qm", "init"]);
  return dir;
}

test("keep → 保留工作树并带回路径；reuse → 直接落在同一棵树上，上一轮改动还在", { timeout: 120_000 }, async () => {
  const repo = makeRepo();
  const isolated = isolateWorktreeRoot();
  const opened: string[] = [];
  try {
    const first = await openChildWorkspace({ cwd: repo, id: uniqueId(), isolate: "worktree" });
    assert.ok(first.worktree, "应拿到独立工作树：" + first.note);
    opened.push(first.cwd);
    writeFileSync(join(first.cwd, "b.txt"), "two\n");

    const kept = await closeChildWorkspace(first, { keep: true });
    assert.match(kept, /worktree kept at/, "keep 时回包必须给出可续派的路径");
    assert.match(kept, /b\.txt/, "保留目录不等于放弃 diff");
    assert.equal(existsSync(first.cwd), true, "keep 之后目录必须还在");

    const second = await openChildWorkspace({
      cwd: repo,
      id: uniqueId(),
      isolate: "worktree",
      reusePath: first.cwd,
    });
    assert.equal(second.cwd, first.cwd);
    assert.equal(second.reusedFrom, first.cwd);
    assert.match(second.note, /reused git worktree/);
    assert.equal(existsSync(join(second.cwd, "b.txt")), true, "续派必须看到上一轮的改动，而不是拿到一份待 apply 的补丁");

    const patch = await closeChildWorkspace(second);
    assert.match(patch, /b\.txt/);
    assert.equal(existsSync(first.cwd), false, "不 keep 的收尾要把复用的工作树摘掉（否则磁盘只增不减）");
  } finally {
    isolated.restore();
    for (const dir of opened) rmSync(dir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test("reuse 指向不存在的路径：不静默退化，照常隔离并把原因写进 note", { timeout: 120_000 }, async () => {
  const repo = makeRepo();
  const isolated = isolateWorktreeRoot();
  try {
    const workspace = await openChildWorkspace({
      cwd: repo,
      id: uniqueId(),
      isolate: "worktree",
      reusePath: join(tmpdir(), "pi-wt-does-not-exist"),
    });
    assert.ok(workspace.worktree, "复用失败要照常给一个新的工作树");
    assert.match(workspace.note, /reuseWorktree 复用失败/);
    assert.match(workspace.note, /路径不存在/);
    await closeChildWorkspace(workspace);
  } finally {
    isolated.restore();
    rmSync(repo, { recursive: true, force: true });
  }
});
