import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditBoardDelivery, DELIVERY_AUDIT_REF } from "./delivery-audit.ts";

const NL = String.fromCharCode(10);

/** 真仓库 + 真黑板：这条链要跨 git / 黑板 / 判重三处，任何一处 mock 掉都测不出问题。 */
function makeRepo() {
  const cwd = mkdtempSync(join(tmpdir(), "delivery-audit-"));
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

test("越界的交付会被自动写成一条 question，且只写一次", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "delivery-audit-board-"));
  try {
    const { setCollabBoardRootForTest, resetCollabBoardsForTest, getCollabBoard } = await import("./collab-board.ts");
    setCollabBoardRootForTest(dir);
    resetCollabBoardsForTest();
    const sessionId = "s-audit";
    const board = getCollabBoard(dir, sessionId);
    /* 派活时钉下的范围：只声明了 a.ts，实际这次提交改了 a.ts + b.ts。 */
    board.post({
      author: { id: "agent:" + sessionId, name: "主 Agent", role: "parent" },
      kind: "note",
      text: "改动范围：a.ts",
      refs: ["scope:4", "file:a.ts"],
    });
    const delivered = board.post({
      author: { id: "seat:coder", name: "Coder", role: "subagent" },
      kind: "artifact",
      text: "改完了",
      refs: ["commit:" + repo.sha, "verify:0:node --test"],
    });

    const verdictText = await auditBoardDelivery({ sessionId, entry: delivered, cwd: repo.cwd });
    assert.match(verdictText ?? "", /越界 1 个文件/);
    assert.match(verdictText ?? "", /b\.ts/);

    const questions = board.read({ limit: 80 }).entries.filter((entry) => entry.kind === "question");
    assert.equal(questions.length, 1, "越界要写成一条 question，让人真的看见");
    assert.deepEqual(questions[0]!.refs?.includes(DELIVERY_AUDIT_REF + delivered.seq), true);

    /* 同一条交付再对账一次：不重复写板（黑板会重放，重复写会刷屏）。 */
    assert.equal(await auditBoardDelivery({ sessionId, entry: delivered, cwd: repo.cwd }), null);
    assert.equal(board.read({ limit: 80 }).entries.filter((entry) => entry.kind === "question").length, 1);

    resetCollabBoardsForTest();
    setCollabBoardRootForTest(null);
  } finally {
    rmSync(repo.cwd, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("没有 commit 锚点的记录不触发对账（没有可对账的 diff）", async () => {
  assert.equal(
    await auditBoardDelivery({
      sessionId: "s-none",
      entry: { seq: 1, at: 1, author: { id: "seat:qa", name: "QA", role: "subagent" }, kind: "artifact", text: "看一眼" },
      cwd: "/tmp",
    }),
    null,
  );
});
