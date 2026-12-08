/**
 * 归属的采集层：JSONL 增量解析、路径相对化、基线快照的"旧改动"。
 *
 * 这三件都容易静默出错（漏一条工具调用 = 归属少一个文件；基线算错 = 旧改动
 * 混进未归属），所以每条都用一个真文件 / 真仓库钉住。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  baselinePreexistingRepoPaths,
  collectWrittenPaths,
  relativizeWrites,
  resetWrittenCacheForTest,
  writtenPathsFromEntry,
} from "./session-attribution-io.ts";
import { captureSessionCheckpoint } from "../lib/session-checkpoints.ts";

function tempDir(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

const assistantLine = (toolName: string, args: Record<string, unknown>): string =>
  JSON.stringify({
    type: "message",
    id: "e1",
    parentId: null,
    timestamp: new Date().toISOString(),
    message: { role: "assistant", content: [{ type: "toolCall", id: "tc-1", name: toolName, arguments: args }] },
  }) + "\n";

test("只认写类工具，读类工具不记账", () => {
  assert.deepEqual(writtenPathsFromEntry(JSON.parse(assistantLine("write", { path: "/r/a.ts" }))), ["/r/a.ts"]);
  assert.deepEqual(writtenPathsFromEntry(JSON.parse(assistantLine("read", { path: "/r/a.ts" }))), []);
  assert.deepEqual(writtenPathsFromEntry(JSON.parse(assistantLine("grep", { path: "/r/a.ts" }))), []);
});

test("edit 的 file_path、multiedit 的 edits[] 都能取到", () => {
  assert.deepEqual(writtenPathsFromEntry(JSON.parse(assistantLine("edit", { file_path: "/r/b.ts" }))), ["/r/b.ts"]);
  assert.deepEqual(
    writtenPathsFromEntry(JSON.parse(assistantLine("multiedit", { edits: [{ path: "/r/c.ts" }, { path: "/r/d.ts" }] }))),
    ["/r/c.ts", "/r/d.ts"],
  );
});

test("前端归一后的 input 字段也能取到", () => {
  const entry = {
    type: "message",
    message: { role: "assistant", content: [{ type: "toolCall", name: "write", input: { path: "/r/e.ts" } }] },
  };
  assert.deepEqual(writtenPathsFromEntry(entry), ["/r/e.ts"]);
});

test("增量读取：追加的记录会被补上，半行不会被吃掉", () => {
  const dir = tempDir("attr-io-");
  const file = path.join(dir, "s.jsonl");
  try {
    writeFileSync(file, assistantLine("write", { path: "/r/a.ts" }));
    resetWrittenCacheForTest();
    assert.deepEqual(collectWrittenPaths(file), ["/r/a.ts"]);

    appendFileSync(file, '{"type":"message","id":"e2","message":{"role":"assistant","content":[{"type":"toolCall","name":"edit"');
    assert.deepEqual(collectWrittenPaths(file), ["/r/a.ts"]);

    appendFileSync(file, ',"arguments":{"path":"/r/b.ts"}}]}}\n');
    assert.deepEqual(collectWrittenPaths(file).sort(), ["/r/a.ts", "/r/b.ts"]);
  } finally {
    resetWrittenCacheForTest();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("文件被重写（变短）时从头重算", () => {
  const dir = tempDir("attr-io-");
  const file = path.join(dir, "s.jsonl");
  try {
    writeFileSync(file, assistantLine("write", { path: "/r/old-a.ts" }) + assistantLine("write", { path: "/r/old-b.ts" }));
    resetWrittenCacheForTest();
    assert.equal(collectWrittenPaths(file).length, 2);

    writeFileSync(file, assistantLine("write", { path: "/r/new.ts" }));
    assert.deepEqual(collectWrittenPaths(file), ["/r/new.ts"]);
  } finally {
    resetWrittenCacheForTest();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("相对化：仓库内的收下，仓库外的丢掉，子目录相对路径按 cwd 解", () => {
  const repo = tempDir("attr-rel-");
  const outsider = tempDir("attr-out-");
  try {
    const got = relativizeWrites({
      repoRoot: repo,
      cwd: path.join(repo, "src", "deep"),
      writes: [path.join(repo, "src", "a.ts"), "a.ts", path.join(outsider, "b.ts")],
    });
    assert.deepEqual(got.sort(), ["src/a.ts", "src/deep/a.ts"]);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(outsider, { recursive: true, force: true });
  }
});

test("基线：会话开始前就脏的路径来自最早那张快照", async () => {
  const dir = tempDir("attr-baseline-");
  const storeDir = tempDir("attr-store-");
  const previousStore = process.env.PIFORGE_SESSION_CHECKPOINT_DIR;
  process.env.PIFORGE_SESSION_CHECKPOINT_DIR = storeDir;
  try {
    const git = (args: string[]) =>
      execFileSync("git", args, {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "t",
          GIT_AUTHOR_EMAIL: "t@t",
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@t",
        },
      });
    git(["init", "-q"]);
    writeFileSync(path.join(dir, "tracked.txt"), "one\n");
    git(["add", "-A"]);
    git(["commit", "-qm", "init"]);
    // 会话开始前：改一个已跟踪文件 + 留一个未跟踪文件。
    writeFileSync(path.join(dir, "tracked.txt"), "two\n");
    writeFileSync(path.join(dir, "untracked.txt"), "x\n");

    const checkpoint = await captureSessionCheckpoint({ sessionId: "sess-base", cwd: dir, leafId: null });
    assert.ok(checkpoint);

    const baseline = await baselinePreexistingRepoPaths({ repoRoot: dir, sessionId: "sess-base" });
    assert.equal(baseline.baselineCommit, checkpoint.commit);
    assert.deepEqual(baseline.paths.sort(), ["tracked.txt", "untracked.txt"]);
  } finally {
    if (previousStore === undefined) delete process.env.PIFORGE_SESSION_CHECKPOINT_DIR;
    else process.env.PIFORGE_SESSION_CHECKPOINT_DIR = previousStore;
    rmSync(dir, { recursive: true, force: true });
    rmSync(storeDir, { recursive: true, force: true });
  }
});

test("没有快照时基线为 null，不猜旧改动", async () => {
  const dir = tempDir("attr-nobase-");
  try {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    const baseline = await baselinePreexistingRepoPaths({ repoRoot: dir, sessionId: "sess-unknown" });
    assert.equal(baseline.baselineCommit, null);
    assert.deepEqual(baseline.paths, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
