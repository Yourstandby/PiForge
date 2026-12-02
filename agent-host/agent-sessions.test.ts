import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { agentSessionDir, encodeSessionDirName, pruneAgentSessions } from "./agent-sessions.ts";

test("session dir name follows the SDK's cwd encoding", () => {
  assert.equal(
    encodeSessionDirName("C:\\Users\\a b\\.pi\\orchestrator-worktrees\\PiForge-23c1a60d"),
    "--C--Users-a b-.pi-orchestrator-worktrees-PiForge-23c1a60d--",
  );
});

function withAgentDir(run: (home: string) => void): void {
  const home = mkdtempSync(join(tmpdir(), "pi-agent-sessions-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(home, "agent");
  try {
    run(home);
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(home, { recursive: true, force: true });
  }
}

test("pruneAgentSessions drops sessions whose worktree is gone and keeps live ones", () => {
  withAgentDir((home) => {
    const live = agentSessionDir("C:/x/.pi/orchestrator-worktrees/PiForge-aaaaaaaa");
    const dead = agentSessionDir("C:/x/.pi/orchestrator-worktrees/PiForge-bbbbbbbb");
    const worktrees = join(home, "worktrees");
    mkdirSync(live, { recursive: true });
    mkdirSync(dead, { recursive: true });
    mkdirSync(join(worktrees, "PiForge-aaaaaaaa", "keep"), { recursive: true });

    const removed = pruneAgentSessions(worktrees);

    assert.equal(removed.length, 1);
    assert.equal(existsSync(live), true);
    assert.equal(existsSync(dead), false);
  });
});

test("pruneAgentSessions refuses to guess when the worktree root is unreadable", () => {
  withAgentDir((home) => {
    const dir = agentSessionDir("C:/x/.pi/orchestrator-worktrees/PiForge-cccccccc");
    mkdirSync(dir, { recursive: true });
    assert.deepEqual(pruneAgentSessions(join(home, "missing")), []);
    assert.equal(existsSync(dir), true);
  });
});
