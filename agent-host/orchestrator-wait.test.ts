import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  resetOrchestratorForTest,
  spawnOrchestratorTask,
  waitForOrchestratorTask,
  type WorkerLaunchHandlers,
} from "./orchestrator.ts";

function fakeWorktree() {
  return async <T>(
    options: { sourceCwd: string; targetCwd: string; branchName?: string },
    operation: (worktree: {
      cwd: string;
      branchName: string;
      repoRoot: string;
      gitDir: string;
      head: string;
      branchOwnerToken: string;
    }) => T | Promise<T>,
  ): Promise<T> => {
    mkdirSync(options.targetCwd, { recursive: true });
    return operation({
      cwd: options.targetCwd,
      branchName: options.branchName ?? "piforge/test",
      repoRoot: options.sourceCwd,
      gitDir: join(options.sourceCwd, ".git", "worktrees", "fake"),
      head: "a".repeat(40),
      branchOwnerToken: "owner",
    });
  };
}

interface Harness {
  id: string;
  handlers: WorkerLaunchHandlers;
}

async function spawnFake(root: string, task = "do the thing"): Promise<Harness> {
  let handlers: WorkerLaunchHandlers | null = null;
  const view = await spawnOrchestratorTask(
    { cwd: "D:/repo", task, parentSessionId: "main" },
    {
      worktreeRoot: join(root, "trees"),
      authorizeTarget: async (path) => path,
      createWorktree: fakeWorktree(),
      launchWorker: (_config, nextHandlers) => {
        handlers = nextHandlers;
        return { pid: 4242, kill: () => {} };
      },
    },
  );
  assert.ok(handlers);
  return { id: view.id, handlers };
}

test("worker 结束时 wait 立刻返回终态快照", async () => {
  const root = mkdtempSync(join(tmpdir(), "piforge-wait-done-"));
  try {
    const harness = await spawnFake(root);
    harness.handlers.onMessage({ type: "ready", pid: 4242 });
    harness.handlers.onMessage({
      type: "finished",
      ok: true,
      output: "done",
      toolCalls: [],
      verification: { verified: true, reason: "ok", evidence: [], checkedAt: 1 },
      filesChanged: ["M src/a.ts"],
    });

    const view = await waitForOrchestratorTask(harness.id, { timeoutMs: 2_000 });
    assert.ok(view);
    assert.equal(view?.status, "exited");
    assert.equal(view?.output, "done");
    assert.deepEqual(view?.filesChanged, ["M src/a.ts"]);
  } finally {
    resetOrchestratorForTest();
    rmSync(root, { recursive: true, force: true });
  }
});

test("还在跑的时候 wait 会一直等，直到结束时才 resolve", async () => {
  const root = mkdtempSync(join(tmpdir(), "piforge-wait-pending-"));
  try {
    const harness = await spawnFake(root);
    harness.handlers.onMessage({ type: "ready", pid: 4242 });

    let resolved = false;
    const pending = waitForOrchestratorTask(harness.id, { timeoutMs: 5_000, pollMs: 20 });
    void pending.then(() => {
      resolved = true;
    });

    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(resolved, false, "还没结束就不该 resolve");

    harness.handlers.onMessage({
      type: "finished",
      ok: true,
      output: "late",
      toolCalls: [],
      verification: { verified: true, reason: "ok", evidence: [], checkedAt: 1 },
      filesChanged: [],
    });

    const view = await pending;
    assert.equal(view?.status, "exited");
    assert.equal(resolved, true);
  } finally {
    resetOrchestratorForTest();
    rmSync(root, { recursive: true, force: true });
  }
});

test("超时返回当前快照，且不杀 worker", async () => {
  const root = mkdtempSync(join(tmpdir(), "piforge-wait-timeout-"));
  let killed = false;
  try {
    const launches: WorkerLaunchHandlers[] = [];
    const view = await spawnOrchestratorTask(
      { cwd: "D:/repo", task: "long", parentSessionId: "main" },
      {
        worktreeRoot: join(root, "trees"),
        authorizeTarget: async (path) => path,
        createWorktree: fakeWorktree(),
        launchWorker: (_config, nextHandlers) => {
          launches.push(nextHandlers);
          return { pid: 9, kill: () => { killed = true; } };
        },
      },
    );
    assert.equal(launches.length, 1);
    launches[0]!.onMessage({ type: "ready", pid: 9 });

    const waited = await waitForOrchestratorTask(view.id, { timeoutMs: 40, pollMs: 10 });
    assert.ok(waited, "超时也要把当前快照交回去，不能返回 null 冒充 lost");
    assert.equal(waited?.status, "running");
    assert.equal(killed, false, "fail-closed：认不出存活状态就不杀");
  } finally {
    resetOrchestratorForTest();
    rmSync(root, { recursive: true, force: true });
  }
});

test("worker 报失败也是终态，wait 照常返回", async () => {
  const root = mkdtempSync(join(tmpdir(), "piforge-wait-fail-"));
  try {
    const harness = await spawnFake(root);
    harness.handlers.onMessage({ type: "ready", pid: 4242 });
    harness.handlers.onMessage({
      type: "finished",
      ok: false,
      output: "",
      toolCalls: [],
      verification: { verified: false, reason: "no evidence", evidence: [], checkedAt: 1 },
      filesChanged: [],
      error: "改不动",
    });

    const view = await waitForOrchestratorTask(harness.id, { timeoutMs: 2_000 });
    assert.equal(view?.status, "crashed");
    assert.equal(view?.error, "改不动");
  } finally {
    resetOrchestratorForTest();
    rmSync(root, { recursive: true, force: true });
  }
});

test("不存在的 id 立刻返回 null，不当成还在等", async () => {
  resetOrchestratorForTest();
  const view = await waitForOrchestratorTask("no-such-worker", { timeoutMs: 5_000, pollMs: 10 });
  assert.equal(view, null);
});
