import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditCommittedDelivery, gitShowFiles, parseNameOnly } from "./git-delivery.ts";

const NL = String.fromCharCode(10);

/** 一个真的临时仓库：这条链要和 git 的真输出对齐，mock 掉等于没测。 */
function makeRepo() {
  const cwd = mkdtempSync(join(tmpdir(), "git-delivery-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  writeFileSync(join(cwd, "a.ts"), "export const a = 1;" + NL);
  writeFileSync(join(cwd, "b.ts"), "export const b = 1;" + NL);
  git("add", "-A");
  git("commit", "-q", "-m", "first");
  return { cwd, sha: git("rev-parse", "HEAD").trim() };
}
test("parseNameOnly：去空行、去重、反斜杠归一成 /", () => {
  /*
   * 去重是必要的：一次提交里 rename 会让新旧两个路径都出现，同一文件算两次会让
   * 「越界 N 个文件」的计数虚高。归一成 / 是因为声明侧两套写法都有。
   */
  const stdout = "lib/a.ts" + NL + NL + "lib\\b.ts" + NL + "lib/a.ts" + NL;
  assert.deepEqual(parseNameOnly(stdout), ["lib/a.ts", "lib/b.ts"]);
  assert.deepEqual(parseNameOnly(""), []);
});

test("gitShowFiles：读真实提交改过的文件，非法 sha 给原因不抛", async () => {
  const repo = makeRepo();
  try {
    const ok = await gitShowFiles(repo.cwd, repo.sha);
    assert.equal(ok.ok, true);
    if (ok.ok) assert.deepEqual(ok.files.sort(), ["a.ts", "b.ts"]);
    /* 短 sha 也认：黑板里人写的常常是 7 位。 */
    const short = await gitShowFiles(repo.cwd, repo.sha.slice(0, 7));
    assert.equal(short.ok, true);
    const bad = await gitShowFiles(repo.cwd, "not-a-sha");
    assert.equal(bad.ok, false);
    if (!bad.ok) assert.match(bad.reason, /commit sha/);
  } finally {
    rmSync(repo.cwd, { recursive: true, force: true });
  }
});
test("交付对账：声明的范围之外的改动会被 git 的真实文件列表抓出来", async () => {
  const repo = makeRepo();
  try {
    /* 证据齐、范围也齐 -> 无问题。 */
    const clean = await auditCommittedDelivery({
      cwd: repo.cwd,
      entry: { refs: ["commit:" + repo.sha, "verify:0:node --test"] },
      declared: ["a.ts", "b.ts"],
    });
    assert.equal(clean.verdict, "");
    assert.deepEqual(clean.commits, [repo.sha]);

    /* 只声明了一个文件，实际改了俩 -> 越界点名。 */
    const over = await auditCommittedDelivery({
      cwd: repo.cwd,
      entry: { refs: ["commit:" + repo.sha, "verify:0:node --test"] },
      declared: ["a.ts"],
    });
    assert.deepEqual(over.outOfScope, ["b.ts"]);
    assert.match(over.verdict, /^越界 1 个文件/);

    /* 没有 commit 锚点就不去问 git：只报 verify 的交付没有可对账的 diff。 */
    const noCommit = await auditCommittedDelivery({
      cwd: repo.cwd,
      entry: { refs: ["verify:0:node --test"] },
      declared: ["a.ts"],
    });
    assert.deepEqual(noCommit.commits, []);
    assert.equal(noCommit.verdict, "");
  } finally {
    rmSync(repo.cwd, { recursive: true, force: true });
  }
});