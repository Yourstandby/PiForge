import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const AGENT_DIR_ENV = "PI_CODING_AGENT_DIR";

function withEnv<T>(root: string, run: () => Promise<T> | T): Promise<T> {
  const previous = process.env[AGENT_DIR_ENV];
  process.env[AGENT_DIR_ENV] = root;
  return Promise.resolve()
    .then(run)
    .finally(() => {
      if (previous === undefined) delete process.env[AGENT_DIR_ENV];
      else process.env[AGENT_DIR_ENV] = previous;
    });
}

test("归属回滚：只反打本回合的改动，别人的未提交改动保留", async () => {
  const root = mkdtempSync(join(tmpdir(), "piforge-file-writes-"));
  const agent = join(root, "agent");
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  const file = join(repo, "app.ts");
  const original = Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n") + "\n";
  writeFileSync(file, original);

  try {
    await withEnv(agent, async () => {
      const mod = await import("./file-writes.ts");
      const before = Buffer.from(original);
      const after = Buffer.from(original.replace("line 1\n", "line 1 mine\n"));
      mod.recordFileWrite({
        sessionId: "s1",
        turnId: "u1",
        parentLeaf: "leaf0",
        tool: "edit",
        path: file,
        before,
        after,
      });
      // 另一个会话改了别的行（未提交）
      writeFileSync(file, after.toString().replace("line 15\n", "line 15 other\n"));

      const entries = mod.findAttributedRollback({ sessionId: "s1", leafId: "leaf0", cwd: repo });
      assert.ok(entries && entries.length === 1);
      const result = await mod.applyAttributedRollback(repo, entries);
      assert.deepEqual(result.restored, ["app.ts"]);
      assert.deepEqual(result.skipped, []);
      const now = readFileSync(file, "utf8");
      assert.ok(!now.includes("line 1 mine"), "本回合的改动静回去了");
      assert.ok(now.includes("line 15 other"), "别的会话的改动保留");
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("归属回滚：同一行被别的会话改过 → 冲突跳过，不覆盖", async () => {
  const root = mkdtempSync(join(tmpdir(), "piforge-file-writes-conflict-"));
  const agent = join(root, "agent");
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  const file = join(repo, "b.ts");
  const original = "a\nb\nc\n";
  writeFileSync(file, original);
  try {
    await withEnv(agent, async () => {
      const mod = await import("./file-writes.ts");
      mod.recordFileWrite({
        sessionId: "s2",
        turnId: "u1",
        parentLeaf: null,
        tool: "edit",
        path: file,
        before: Buffer.from(original),
        after: Buffer.from("a\nMINE\nc\n"),
      });
      writeFileSync(file, "a\nTHEIRS\nc\n");
      const entries = mod.findAttributedRollback({ sessionId: "s2", leafId: "u1", cwd: repo });
      assert.ok(entries);
      const result = await mod.applyAttributedRollback(repo, entries);
      assert.equal(result.restored.length, 0);
      assert.equal(result.skipped.length, 1);
      assert.equal(readFileSync(file, "utf8"), "a\nTHEIRS\nc\n", "冲突时文件不动");
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("归属回滚：新建/删除文件按是否被人动过决定，且只认本回合的记录", async () => {
  const root = mkdtempSync(join(tmpdir(), "piforge-file-writes-create-"));
  const agent = join(root, "agent");
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  const created = join(repo, "new.ts");
  writeFileSync(created, "export const x = 1;\n");
  try {
    await withEnv(agent, async () => {
      const mod = await import("./file-writes.ts");
      mod.recordFileWrite({
        sessionId: "s3",
        turnId: "u1",
        parentLeaf: "leaf-1",
        tool: "write",
        path: created,
        before: null,
        after: Buffer.from("export const x = 1;\n"),
      });
      assert.equal(mod.findAttributedRollback({ sessionId: "s3", leafId: "leaf-1", cwd: repo })?.length, 1);
      assert.equal(mod.findAttributedRollback({ sessionId: "s3", leafId: "nope", cwd: repo }), null);
      const entries = mod.findAttributedRollback({ sessionId: "s3", leafId: "u1", cwd: repo });
      assert.ok(entries);
      const result = await mod.applyAttributedRollback(repo, entries);
      assert.deepEqual(result.removed, ["new.ts"]);
      assert.equal(existsSync(created), false);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
