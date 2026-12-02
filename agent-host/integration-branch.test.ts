import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MergeBackError } from "./orchestrator-merge.ts";
import {
  ensureIntegrationBranch,
  ensureIntegrationWorktree,
  integrationBranchName,
  mergeWorkerIntoIntegration,
  type GitLike,
} from "./integration-branch.ts";

/**
 * 真 git 用例的开关。
 *
 * 为什么默认关掉：`git worktree add` 在 Windows + 全量并发跑（`verify --precommit`
 * 会同时起上百个测试文件）时会稳定失败 ——
 *   "Unable to create .../.git/index.lock: No such file or directory"
 * 单跑永远绿，并发跑必红。这种测试留在闸门里只会教人 `--no-verify`，比没有更糟。
 *
 * 但"主 checkout 一个字节都不动"这条性质必须有人证明，所以用例保留，用
 * `PIFORGE_GIT_INTEGRATION_TESTS=1 node --test agent-host/integration-branch.test.ts`
 * 单独验。多轮交互（复用同一棵树 / STALE / add 失败）另外用假 runner 常驻覆盖。
 */
const REAL_GIT = process.env.PIFORGE_GIT_INTEGRATION_TESTS === "1";
const realGitOnly = REAL_GIT ? {} : { skip: "需要真 git：PIFORGE_GIT_INTEGRATION_TESTS=1" };

function gitIn(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
}

function commit(cwd: string, message: string): void {
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", message], {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

interface TempRepo {
  repo: string;
  worktreeRoot: string;
  cleanup: () => void;
}

/** 一个只有一次提交的临时仓库，分支名固定 main。 */
function makeRepo(): TempRepo {
  const repo = mkdtempSync(join(tmpdir(), "piforge-integ-repo-"));
  const worktreeRoot = mkdtempSync(join(tmpdir(), "piforge-integ-wt-"));
  execFileSync("git", ["init", "-q"], { cwd: repo, stdio: "ignore" });
  gitIn(repo, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  writeFileSync(join(repo, "a.txt"), "v1\n", "utf8");
  gitIn(repo, ["add", "."]);
  commit(repo, "init");
  return {
    repo,
    worktreeRoot,
    cleanup: () => {
      try {
        gitIn(repo, ["worktree", "prune"]);
      } catch {
        // 清理是尽力而为
      }
      rmSync(repo, { recursive: true, force: true });
      rmSync(worktreeRoot, { recursive: true, force: true });
    },
  };
}

function addWorkerBranch(repo: string, branch: string, file: string, content: string): void {
  gitIn(repo, ["checkout", "-q", "-b", branch]);
  writeFileSync(join(repo, file), content, "utf8");
  gitIn(repo, ["add", "."]);
  commit(repo, `add ${file}`);
  gitIn(repo, ["checkout", "-q", "main"]);
}

test("integration 分支名会被清洗成 git 能接受的样子", () => {
  assert.equal(integrationBranchName("t1"), "integration/t1");
  assert.equal(integrationBranchName("bad name"), "integration/bad-name");
  assert.equal(integrationBranchName("  "), "integration/unknown");
});

test("真 git：分支不在就建，已有就不重置", realGitOnly, async () => {
  const { repo, cleanup } = makeRepo();
  try {
    const first = await ensureIntegrationBranch({ repoRoot: repo, taskId: "t" });
    assert.equal(first.ok, true);
    assert.equal(first.created, true);
    assert.equal(first.branchName, "integration/t");

    const second = await ensureIntegrationBranch({ repoRoot: repo, taskId: "t" });
    assert.equal(second.ok, true);
    assert.equal(second.created, false, "重置会丢掉前面几轮的合流");
  } finally {
    cleanup();
  }
});

test("真 git：合流进 integration/<taskId>，主 checkout 一个字节都不动", realGitOnly, async () => {
  const { repo, worktreeRoot, cleanup } = makeRepo();
  try {
    addWorkerBranch(repo, "worker/t/a1", "b.txt", "from worker\n");
    assert.equal(existsSync(join(repo, "b.txt")), false);

    const result = await mergeWorkerIntoIntegration({
      repoRoot: repo,
      taskId: "t",
      workerBranch: "worker/t/a1",
      root: worktreeRoot,
    });

    assert.equal(result.ok, true, result.reason ?? "");
    assert.equal(result.targetBranch, "integration/t");
    assert.ok(result.commit);

    // 主 checkout 的 HEAD 没动
    assert.equal(gitIn(repo, ["rev-parse", "--abbrev-ref", "HEAD"]).trim(), "main");
    // 主分支里也没有那个文件 —— 这是"绝不碰主 checkout"的硬证据
    assert.equal(existsSync(join(repo, "b.txt")), false);
    assert.throws(() => gitIn(repo, ["show", "main:b.txt"]));
    // integration 分支拿到了
    assert.match(gitIn(repo, ["show", "integration/t:b.txt"]), /from worker/);
  } finally {
    cleanup();
  }
});

test("真 git：合一个不存在的分支要报错，不是静默成功", realGitOnly, async () => {
  const { repo, worktreeRoot, cleanup } = makeRepo();
  try {
    const result = await mergeWorkerIntoIntegration({
      repoRoot: repo,
      taskId: "t",
      workerBranch: "worker/t/ghost",
      root: worktreeRoot,
    });
    assert.equal(result.ok, false);
    assert.ok(result.code);
    assert.ok((result.reason ?? "").length > 0);
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// 多轮交互用假 git 覆盖。
//
// 不是为了省时间：真 git 的 `worktree add` 在 Windows + 全量并发跑时会抖
// （"Unable to create .../.git/index.lock: No such file or directory"），
// 单跑永远绿、并发跑必红，那种测试留在闸门里只会教人 --no-verify。
// 所以"复用同一棵树"这条性质用假 runner 钉死，"主 checkout 不动"那条用真 git 钉死。
// ---------------------------------------------------------------------------

function fakeGit(handlers: {
  list?: () => string;
  addCode?: number;
  addStderr?: string;
  recorded?: string[][];
}): GitLike {
  return async (args) => {
    handlers.recorded?.push(args);
    if (args[0] === "rev-parse") return { code: 0, stdout: "", stderr: "" };
    if (args[0] === "worktree" && args[1] === "prune") return { code: 0, stdout: "", stderr: "" };
    if (args[0] === "worktree" && args[1] === "list") {
      return { code: 0, stdout: handlers.list?.() ?? "", stderr: "" };
    }
    if (args[0] === "worktree" && args[1] === "add") {
      return { code: handlers.addCode ?? 0, stdout: "", stderr: handlers.addStderr ?? "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
}

test("已有工作树就直接复用，不再 add —— 否则第二轮拿到的是空树", async () => {
  const root = mkdtempSync(join(tmpdir(), "piforge-integ-fake-"));
  try {
    const existing = join(root, "integration-t");
    const recorded: string[][] = [];
    const git = fakeGit({
      list: () => `worktree ${existing}\nHEAD abc\nbranch refs/heads/integration/t\n\n`,
      recorded,
    });

    const result = await ensureIntegrationWorktree({ repoRoot: "/repo", taskId: "t", root, git });
    assert.equal(result.ok, true);
    assert.equal(result.cwd, existing);
    assert.equal(
      recorded.some((args) => args[0] === "worktree" && args[1] === "add"),
      false,
      "已经挂好的树不该再 add 一次",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("目录在但没挂到目标分支 -> 报 E_WORKTREE_STALE，不猜也不删", async () => {
  const root = mkdtempSync(join(tmpdir(), "piforge-integ-stale-"));
  try {
    mkdirSync(join(root, "integration-t"), { recursive: true });
    const git = fakeGit({ list: () => "" });
    const result = await ensureIntegrationWorktree({ repoRoot: "/repo", taskId: "t", root, git });
    assert.equal(result.ok, false);
    assert.equal(result.code, "E_WORKTREE_STALE");
    assert.equal(existsSync(join(root, "integration-t")), true, "残骸不许静默删掉");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("add 失败且回读不到 -> E_WORKTREE_ADD_FAILED，把 git 原话带回去", async () => {
  const root = mkdtempSync(join(tmpdir(), "piforge-integ-addfail-"));
  try {
    const git = fakeGit({ list: () => "", addCode: 1, addStderr: "fatal: boom" });
    const result = await ensureIntegrationWorktree({ repoRoot: "/repo", taskId: "t", root, git });
    assert.equal(result.ok, false);
    assert.equal(result.code, "E_WORKTREE_ADD_FAILED");
    assert.match(result.reason ?? "", /boom/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("合流抛 MergeBackError：把 code 与原因原样交回去", async () => {
  const root = mkdtempSync(join(tmpdir(), "piforge-integ-mergeerr-"));
  try {
    const existing = join(root, "integration-t");
    mkdirSync(existing, { recursive: true });
    const git = fakeGit({
      list: () => `worktree ${existing}\nHEAD abc\nbranch refs/heads/integration/t\n\n`,
    });
    const result = await mergeWorkerIntoIntegration({
      repoRoot: "/repo",
      taskId: "t",
      workerBranch: "worker/t/a1",
      root,
      git,
      merge: async () => {
        throw new MergeBackError("E_CONFLICT", "merge conflicted and was aborted");
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, "E_CONFLICT");
    assert.match(result.reason ?? "", /aborted/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
