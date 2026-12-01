import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyPatchToRepo, filesInPatch } from "./fabric-apply.ts";
import { cleanGitEnv } from "./fabric-worktree.ts";

function initRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), "pi-fabric-apply-repo-"));
  execFileSync("git", ["init", "-q", repo], { windowsHide: true, env: cleanGitEnv() });
  execFileSync("git", ["-C", repo, "config", "user.email", "t@example.com"], { windowsHide: true, env: cleanGitEnv() });
  execFileSync("git", ["-C", repo, "config", "user.name", "t"], { windowsHide: true, env: cleanGitEnv() });
  writeFileSync(join(repo, "a.txt"), "one\n", "utf8");
  execFileSync("git", ["-C", repo, "add", "-A"], { windowsHide: true, env: cleanGitEnv() });
  execFileSync("git", ["-C", repo, "commit", "-qm", "init"], { windowsHide: true, env: cleanGitEnv() });
  return repo;
}

const PATCH = [
  "diff --git a/a.txt b/a.txt",
  "--- a/a.txt",
  "+++ b/a.txt",
  "@@ -1 +1,2 @@",
  " one",
  "+two",
  "",
].join("\n");

test("dry-run 默认：能干净应用也不写文件", async () => {
  const repo = initRepo();
  try {
    const result = await applyPatchToRepo({ repo, patch: Buffer.from(PATCH, "utf8") });
    assert.equal(result.ok, true);
    assert.equal(result.ok && result.dryRun, true);
    assert.equal(readFileSync(join(repo, "a.txt"), "utf8"), "one\n");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("确认后真的落地：文件内容变化，但不是自动提交", async () => {
  const repo = initRepo();
  try {
    const result = await applyPatchToRepo({ repo, patch: Buffer.from(PATCH, "utf8"), dryRun: false });
    assert.equal(result.ok, true);
    // Windows 上 core.autocrlf 会把写入变成 CRLF，断言前先归一化
    assert.equal(readFileSync(join(repo, "a.txt"), "utf8").replace(/\r\n/g, "\n"), "one\ntwo\n");
    const status = execFileSync("git", ["-C", repo, "status", "--porcelain"], {
      encoding: "utf8",
      windowsHide: true,
      env: cleanGitEnv(),
    });
    // 有改动但没提交：合不合、怎么提交由人决定
    assert.match(status, /a\.txt/);
    assert.equal(
      execFileSync("git", ["-C", repo, "log", "--oneline"], {
        encoding: "utf8",
        windowsHide: true,
        env: cleanGitEnv(),
      })
        .trim()
        .split("\n").length,
      1,
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("冲突时拒绝应用，且本地文件一个字节都不动", async () => {
  const repo = initRepo();
  try {
    writeFileSync(join(repo, "a.txt"), "completely different\n", "utf8");
    const result = await applyPatchToRepo({ repo, patch: Buffer.from(PATCH, "utf8"), dryRun: false });
    assert.equal(result.ok, false);
    assert.equal(result.ok === false && result.code, "E_APPLY_CONFLICT");
    assert.equal(readFileSync(join(repo, "a.txt"), "utf8"), "completely different\n");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("空补丁与非仓库各自给出可识别错误", async () => {
  const repo = initRepo();
  const plain = mkdtempSync(join(tmpdir(), "pi-fabric-apply-plain-"));
  try {
    const empty = await applyPatchToRepo({ repo, patch: Buffer.alloc(0) });
    assert.equal(empty.ok === false && empty.code, "E_PATCH_EMPTY");
    const notRepo = await applyPatchToRepo({ repo: plain, patch: Buffer.from(PATCH, "utf8") });
    assert.equal(notRepo.ok === false && notRepo.code, "E_NOT_A_REPO");
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(plain, { recursive: true, force: true });
  }
});

test("dry-run 与真实应用都会给出「会改/已改哪些文件」", async () => {
  const repo = initRepo();
  try {
    const patch = Buffer.from(PATCH, "utf8");
    const dry = await applyPatchToRepo({ repo, patch });
    assert.equal(dry.ok, true);
    assert.deepEqual(dry.ok ? dry.files : [], ["a.txt"]);
    assert.deepEqual(filesInPatch(patch), ["a.txt"]);

    const applied = await applyPatchToRepo({ repo, patch, dryRun: false });
    assert.equal(applied.ok, true);
    assert.deepEqual(applied.ok ? applied.files : [], ["a.txt"]);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

