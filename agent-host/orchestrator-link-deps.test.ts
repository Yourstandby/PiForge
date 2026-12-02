import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { linkDependenciesIntoWorktree, matchesWorkerId } from "./orchestrator.ts";

const tempDir = (prefix: string) => mkdtempSync(path.join(tmpdir(), prefix));

test("worktree 里的 node_modules 指回主仓库（零拷贝），缺依赖时 worker 才能过 pre-commit", () => {
  const repo = tempDir("pi-link-repo-");
  const worktree = tempDir("pi-link-wt-");
  mkdirSync(path.join(repo, "node_modules", "minimatch"), { recursive: true });
  writeFileSync(path.join(repo, "node_modules", "minimatch", "index.js"), "module.exports = 1;\n");

  linkDependenciesIntoWorktree(worktree, repo);

  const linked = path.join(worktree, "node_modules");
  assert.equal(existsSync(linked), true, "worktree 应该有 node_modules");
  assert.equal(existsSync(path.join(linked, "minimatch", "index.js")), true, "链接要能真的解析到依赖");
});

test("主仓库没有 node_modules 时什么也不做（不能凭空造目录）", () => {
  const repo = tempDir("pi-link-bare-");
  const worktree = tempDir("pi-link-wt2-");
  linkDependenciesIntoWorktree(worktree, repo);
  assert.equal(existsSync(path.join(worktree, "node_modules")), false);
});

test("worktree 里已有 node_modules 时不覆盖", () => {
  const repo = tempDir("pi-link-repo2-");
  const worktree = tempDir("pi-link-wt3-");
  mkdirSync(path.join(repo, "node_modules"), { recursive: true });
  mkdirSync(path.join(worktree, "node_modules", "own"), { recursive: true });
  linkDependenciesIntoWorktree(worktree, repo);
  assert.equal(existsSync(path.join(worktree, "node_modules", "own")), true, "已有的不能被替换");
});

test("matchesWorkerId 同时认 id 与 name", () => {
  const view = { id: "b0d3ad3f-1111-2222", name: "readme-hello" };
  assert.equal(matchesWorkerId(view, "b0d3ad3f-1111-2222"), true);
  assert.equal(matchesWorkerId(view, "readme-hello"), true, "按 name 查不到是本次报告的 bug");
  assert.equal(matchesWorkerId(view, "readme-hello-nope"), false);
  assert.equal(matchesWorkerId(view, ""), false);
});
