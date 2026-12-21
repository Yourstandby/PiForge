import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createDesktopFileWriteFactory } from "./desktop-file-write-extension.ts";
import { readCheckpointStore } from "../lib/session-checkpoints.ts";

test("before_agent_start 用宿主自己的 leaf 拍快照", async () => {
  const dir = mkdtempSync(join(tmpdir(), "piforge-fw-"));
  const storeDir = mkdtempSync(join(tmpdir(), "piforge-ckpt-"));
  process.env.PIFORGE_SESSION_CHECKPOINT_DIR = storeDir;
  const e = {
    ...process.env,
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@t",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@t",
  };
  const git = (args: string[]) => execFileSync("git", args, { cwd: dir, env: e, stdio: "ignore" });
  try {
    git(["init", "-q"]);
    writeFileSync(join(dir, "a.txt"), "one\n");
    git(["add", "-A"]);
    git(["commit", "-qm", "init"]);
    writeFileSync(join(dir, "a.txt"), "two\n");
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const pi = {
      on: (name: string, fn: (...args: unknown[]) => unknown) => handlers.set(name, fn),
    };
    createDesktopFileWriteFactory()(pi as never);
    const handler = handlers.get("before_agent_start");
    assert.ok(handler);
    await handler(
      {},
      {
        cwd: dir,
        sessionManager: {
          getSessionId: () => "sess-ext",
          getLeafId: () => "leaf-9",
          getBranch: () => [],
        },
      },
    );
    const store = readCheckpointStore("sess-ext");
    assert.equal(store.entries.length, 1);
    assert.equal(store.entries[0].leafId, "leaf-9");
  } finally {
    delete process.env.PIFORGE_SESSION_CHECKPOINT_DIR;
    rmSync(dir, { recursive: true, force: true });
    rmSync(storeDir, { recursive: true, force: true });
  }
});
