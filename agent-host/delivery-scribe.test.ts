/**
 * 交付落板的 Host 侧：一轮收尾时该不该补 artifact、补的时候写什么。
 *
 * 用真实 git 仓库跑（临时目录），因为这条链路的价值全在"git 事实 → 黑板记录"这一步：
 * 把取数换成桩，测的就只剩字符串拼接了。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseCommitLog } from "./git-delivery.ts";
import { scribeTurnDelivery } from "./delivery-scribe.ts";
import { getCollabBoard, collabBoardPath } from "./collab-board.ts";
import { setCollabBoardRootForTest, resetCollabBoardsForTest } from "./collab-board.ts";

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "pf-scribe-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  return dir;
}

function commit(dir: string, file: string, message: string): void {
  writeFileSync(join(dir, file), message + "\n");
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", message], { cwd: dir });
}

test("commit log 解析：sha / 时刻 / message 全文都拿得到", () => {
  const parsed = parseCommitLog("abc123\u001f1700000000\u001ffix: 说明\n\n正文\u001e\n");
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0]?.sha, "abc123");
  assert.equal(parsed[0]?.at, 1_700_000_000_000);
  assert.match(parsed[0]?.message ?? "", /正文/);
});

test("一轮里提交过东西又没写板：收尾时自动补一条 artifact，带 commit 锚点", async () => {
  resetCollabBoardsForTest();
  const agentDir = mkdtempSync(join(tmpdir(), "pf-agent-"));
  setCollabBoardRootForTest(agentDir);
  const cwd = repo();
  const sessionId = "s-scribe-1";

  /* 黑板文件必须先存在（没用过黑板的会话不该被凭空造出一个文件）。 */
  const board = getCollabBoard(agentDir, sessionId);
  assert.ok(collabBoardPath(agentDir, sessionId).length > 0);
  board.post({ author: { id: "u", name: "人", role: "user" }, kind: "note", text: "开工" });

  const startedAt = Date.now() - 1_000;
  commit(cwd, "a.txt", "fix: 改一处\n\nPiForge-Session: " + sessionId);

  const outcome = await scribeTurnDelivery({ sessionId, turnStartedAt: startedAt, agentDir, cwd });
  assert.equal(outcome, "posted");
  const entries = board.read({ limit: 20 }).entries;
  const artifact = entries.find((row) => row.kind === "artifact");
  assert.ok(artifact, "交付记录必须真的写进板子");
  assert.ok((artifact?.refs ?? []).some((ref) => /^commit:[0-9a-f]{7,40}$/.test(ref)), "要带 commit 锚点，gate 才认");

  /* 再跑一次：同一批提交不许写第二遍。 */
  assert.equal(await scribeTurnDelivery({ sessionId, turnStartedAt: startedAt, agentDir, cwd }), "skipped-nothing");
  assert.equal(board.read({ limit: 50 }).entries.filter((row) => row.kind === "artifact").length, 1);
});

test("别人的提交（写了别的会话 trailer）不算本会话的交付", async () => {
  resetCollabBoardsForTest();
  const agentDir = mkdtempSync(join(tmpdir(), "pf-agent2-"));
  setCollabBoardRootForTest(agentDir);
  const cwd = repo();
  const sessionId = "s-mine";
  const board = getCollabBoard(agentDir, sessionId);
  board.post({ author: { id: "u", name: "人", role: "user" }, kind: "note", text: "开工" });

  const startedAt = Date.now() - 1_000;
  commit(cwd, "b.txt", "fix: 别人的\n\nPiForge-Session: s-other");
  assert.equal(await scribeTurnDelivery({ sessionId, turnStartedAt: startedAt, agentDir, cwd }), "skipped-nothing");
  assert.equal(board.read({ limit: 20 }).entries.filter((row) => row.kind === "artifact").length, 0);
});
