import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  cleanGitEnv,
  createGitWorktreeProvider,
  describeWorkspace,
  ensureRepoForUrl,
  isGitUrl,
  repoCachePath,
  resolveRepoRoot,
} from "./fabric-worktree.ts";
import { createSubagentRunner } from "./fabric-runner.ts";

function initRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), "pi-fabric-repo-"));
  execFileSync("git", ["init", "-q", repo], { windowsHide: true, env: cleanGitEnv() });
  execFileSync("git", ["-C", repo, "config", "user.email", "t@example.com"], { windowsHide: true, env: cleanGitEnv() });
  execFileSync("git", ["-C", repo, "config", "user.name", "t"], { windowsHide: true, env: cleanGitEnv() });
  writeFileSync(join(repo, "a.txt"), "one\n", "utf8");
  execFileSync("git", ["-C", repo, "add", "-A"], { windowsHide: true, env: cleanGitEnv() });
  execFileSync("git", ["-C", repo, "commit", "-qm", "init"], { windowsHide: true, env: cleanGitEnv() });
  return repo;
}

test("不是 git 仓库时退回普通目录，不阻断任务", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-fabric-wt-"));
  try {
    const provider = createGitWorktreeProvider(agentDir);
    const workspace = await provider({ taskId: "aaaaaaaaaaaaaaaa", hint: join(agentDir, "nope") });
    assert.ok(workspace.cwd.includes("aaaaaaaaaaaaaaaa"));
    assert.equal(workspace.diff, undefined);
    await workspace.cleanup?.();
  } finally {
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("git 仓库：在 worktree 里跑，diff 含改动，清理后目录消失", async () => {
  const repo = initRepo();
  const agentDir = mkdtempSync(join(tmpdir(), "pi-fabric-wt-"));
  try {
    const root = await resolveRepoRoot(repo);
    assert.ok(root && root.toLowerCase().endsWith(basename(repo).toLowerCase()));
    const provider = createGitWorktreeProvider(agentDir);
    const workspace = await provider({ taskId: "bbbbbbbbbbbbbbbb", hint: repo });
    const runner = createSubagentRunner(agentDir, {
      prepareWorkspace: async () => workspace,
      spawn: async (input) => {
        writeFileSync(join(input.cwd, "a.txt"), "one\ntwo\n", "utf8");
        writeFileSync(join(input.cwd, "b.txt"), "brand new\n", "utf8");
        return { ok: true, text: "改好了 a.txt 与 b.txt" };
      },
    });
    const result = await runner.run({
      taskId: "bbbbbbbbbbbbbbbb",
      prompt: "改点东西",
      workspaceHint: repo,
      grant: "workspace-rw",
      tools: [],
      input: null,
      signal: new AbortController().signal,
      onProgress: () => undefined,
    });
    const diff = result.diff?.toString("utf8") ?? "";
    assert.match(diff, /a\.txt/);
    assert.match(diff, /b\.txt/);
    assert.match(diff, /\+two/);
    // 清理之后：worktree 目录不该留下，仓库登记也应该清空
    assert.equal(existsSync(workspace.cwd), false);
    const worktrees = execFileSync("git", ["-C", repo, "worktree", "list", "--porcelain"], {
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(worktrees.includes("bbbbbbbbbbbbbbbb"), false);
    // 本机仓库的 HEAD 未被改动
    assert.equal(existsSync(join(repo, "b.txt")), false);
    mkdirSync(join(repo, "keep"), { recursive: true });
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("describeWorkspace：有 origin 用远端 URL，没有就退回仓库根路径", async () => {
  const repo = initRepo();
  const bare = mkdtempSync(join(tmpdir(), "pi-fabric-origin-"));
  try {
    const described = await describeWorkspace(repo);
    assert.equal(described.toLowerCase().endsWith(basename(repo).toLowerCase()), true);
    execFileSync("git", ["init", "-q", "--bare", bare], { windowsHide: true, env: cleanGitEnv() });
    execFileSync("git", ["-C", repo, "remote", "add", "origin", bare], { windowsHide: true, env: cleanGitEnv() });
    assert.equal(await describeWorkspace(repo), bare);
    assert.equal(isGitUrl("git@github.com:a/b.git"), true);
    assert.equal(isGitUrl("https://example.com/a/b.git"), true);
    assert.equal(isGitUrl("C:/work/repo"), false);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(bare, { recursive: true, force: true });
  }
});

test("ensureRepoForUrl：没有缓存就克隆，之后复用同一份（不重复克隆）", async () => {
  const origin = initRepo();
  const agentDir = mkdtempSync(join(tmpdir(), "pi-fabric-cache-"));
  try {
    const first = await ensureRepoForUrl(agentDir, origin);
    assert.ok(first && existsSync(join(first, "HEAD")), "应该克隆出 bare 仓库");
    const second = await ensureRepoForUrl(agentDir, origin);
    assert.equal(second, first);
    assert.equal(repoCachePath(agentDir, origin), first);
    // 坏 URL 不抛，返回 null（调用方退回普通目录）
    assert.equal(await ensureRepoForUrl(agentDir, join(agentDir, "nope"), { timeoutMs: 5_000 }), null);
  } finally {
    rmSync(origin, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("URL 形式的 hint 会经由缓存克隆建出 worktree", async () => {
  const origin = initRepo();
  const agentDir = mkdtempSync(join(tmpdir(), "pi-fabric-wt-url-"));
  try {
    const provider = createGitWorktreeProvider(agentDir);
    const workspace = await provider({ taskId: "dddddddddddddddd", hint: origin });
    assert.ok(existsSync(join(workspace.cwd, "a.txt")), "worktree 里应该有仓库文件");
    const diff = workspace.diff ? await workspace.diff() : null;
    assert.equal(diff, null);
    await workspace.cleanup?.();
    assert.equal(existsSync(workspace.cwd), false);
  } finally {
    rmSync(origin, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});

