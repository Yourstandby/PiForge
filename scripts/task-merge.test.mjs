import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { git, isClean, mergeIntoIntegration, sliceBranch } from "./task-merge.mjs";
import { parseContract } from "./task-contract.mjs";

function initRepo() {
  const repo = mkdtempSync(path.join(tmpdir(), "pi-merge-"));
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["config", "user.email", "test@example.com"]);
  git(repo, ["config", "user.name", "test"]);
  writeFileSync(path.join(repo, "base.txt"), "base\n");
  git(repo, ["add", "-A"]);
  const committed = git(repo, ["commit", "-q", "-m", "init"]);
  assert.equal(committed.ok, true, committed.stderr);
  return repo;
}

function makeBranch(repo, branch, file, content) {
  git(repo, ["checkout", "-q", "-B", branch, "main"]);
  writeFileSync(path.join(repo, file), content);
  git(repo, ["add", "-A"]);
  const committed = git(repo, ["commit", "-q", "-m", "touch " + file]);
  assert.equal(committed.ok, true, committed.stderr);
  git(repo, ["checkout", "-q", "main"]);
}

function contractFor(raw) {
  return parseContract(JSON.stringify({ taskId: "t1", ...raw }), "test");
}

const twoSlices = [
  { id: "w1", paths: ["a.txt"], verify: ["npm run verify -- --changed"], brief: "写 a", diffLines: 10 },
  { id: "w2", paths: ["b.txt"], verify: ["npm run verify -- --changed"], brief: "写 b", diffLines: 5 },
];

test("sliceBranch 默认命名", () => {
  const contract = contractFor({ slices: twoSlices });
  assert.equal(sliceBranch(contract, contract.slices[0]), "worker/t1/w1");
});

test("互不相交的两个分支依次合进 integration", () => {
  const repo = initRepo();
  makeBranch(repo, "worker/t1/w1", "a.txt", "a\n");
  makeBranch(repo, "worker/t1/w2", "b.txt", "b\n");
  const result = mergeIntoIntegration({ repoRoot: repo, contract: contractFor({ slices: twoSlices }) });
  assert.equal(result.status, "merged", JSON.stringify(result));
  assert.equal(result.ok, true);
  assert.deepEqual(result.merged.map((item) => item.id), ["w2", "w1"]);
  assert.equal(git(repo, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout, "integration/t1");
  assert.equal(git(repo, ["cat-file", "-e", "HEAD:a.txt"]).ok, true);
  assert.equal(git(repo, ["cat-file", "-e", "HEAD:b.txt"]).ok, true);
});

test("路径声明不对导致冲突时 abort 并标 needs-replan", () => {
  const repo = initRepo();
  makeBranch(repo, "worker/t1/w1", "base.txt", "one\n");
  makeBranch(repo, "worker/t1/w2", "base.txt", "two\n");
  const result = mergeIntoIntegration({ repoRoot: repo, contract: contractFor({ slices: twoSlices }) });
  assert.equal(result.status, "needs-replan");
  assert.equal(result.ok, false);
  assert.equal(result.conflicted.length, 1);
  assert.deepEqual(result.conflicted[0].files, ["base.txt"]);
  assert.equal(git(repo, ["status", "--porcelain"]).stdout, "");
  assert.equal(git(repo, ["ls-files", "--unmerged"]).stdout, "");
});

test("缺 worker 分支记为 incomplete 且不合任何东西", () => {
  const repo = initRepo();
  makeBranch(repo, "worker/t1/w1", "a.txt", "a\n");
  const result = mergeIntoIntegration({ repoRoot: repo, contract: contractFor({ slices: twoSlices }) });
  assert.equal(result.status, "incomplete");
  assert.equal(result.ok, false);
  assert.deepEqual(result.missing.map((item) => item.id), ["w2"]);
  assert.deepEqual(result.merged.map((item) => item.id), ["w1"]);
});

test("演练模式不切分支、不动工作区", () => {
  const repo = initRepo();
  makeBranch(repo, "worker/t1/w1", "a.txt", "a\n");
  makeBranch(repo, "worker/t1/w2", "b.txt", "b\n");
  const result = mergeIntoIntegration({ repoRoot: repo, contract: contractFor({ slices: twoSlices }), dryRun: true });
  assert.equal(result.ok, true);
  assert.equal(result.dryRun, true);
  assert.equal(git(repo, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout, "main");
  assert.equal(git(repo, ["rev-parse", "--verify", "--quiet", "refs/heads/integration/t1"]).ok, false);
});

test("未跟踪的 .pi/tasks 不算脏（--write-md 刚生成的契约不该自锁），其它未跟踪文件算脏", () => {
  const repo = initRepo();
  makeBranch(repo, "worker/t1/w1", "a.txt", "a\n");
  makeBranch(repo, "worker/t1/w2", "b.txt", "b\n");
  mkdirSync(path.join(repo, ".pi", "tasks", "t1"), { recursive: true });
  writeFileSync(path.join(repo, ".pi", "tasks", "t1", "contract.json"), "{}");
  writeFileSync(path.join(repo, ".pi", "tasks", "t1", "contract.md"), "x");
  assert.equal(isClean(repo), true);

  const result = mergeIntoIntegration({ repoRoot: repo, contract: contractFor({ slices: twoSlices }) });
  assert.equal(result.ok, true, JSON.stringify(result));

  writeFileSync(path.join(repo, "stray.ts"), "x");
  assert.equal(isClean(repo), false);
});

test("dry-run 也拒绝脏工作区（预演放过、真跑拒绝会误导）", () => {
  const repo = initRepo();
  makeBranch(repo, "worker/t1/w1", "a.txt", "a\n");
  writeFileSync(path.join(repo, "dirty.ts"), "x");
  const result = mergeIntoIntegration({ repoRoot: repo, contract: contractFor({ slices: twoSlices }), dryRun: true });
  assert.equal(result.status, "dirty");
  assert.equal(result.ok, false);
});

test("工作区脏时拒绝合流", () => {
  const repo = initRepo();
  makeBranch(repo, "worker/t1/w1", "a.txt", "a\n");
  writeFileSync(path.join(repo, "base.txt"), "dirty\n");
  const result = mergeIntoIntegration({ repoRoot: repo, contract: contractFor({ slices: twoSlices }) });
  assert.equal(result.status, "dirty");
  assert.equal(result.ok, false);
});
