import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OrchestratorTaskView } from "../contract/domains/orchestrator.ts";
import type { GitLike } from "./integration-branch.ts";
import { createIntegrationVerify, toWorkerHandleResult } from "./loop-runtime.ts";

function viewOf(patch: Partial<OrchestratorTaskView>): OrchestratorTaskView {
  return {
    id: "w1",
    name: "worker",
    task: "do it",
    parentSessionId: "main",
    parentTaskId: null,
    status: "running",
    activity: "working",
    cwd: "D:/repo/wt",
    branchName: "task/a",
    repoRoot: "D:/repo",
    workerPid: 1,
    startedAt: 1,
    finishedAt: null,
    durationMs: 0,
    verified: false,
    output: "",
    toolCalls: [],
    filesChanged: [],
    verification: { verified: false, reason: "", evidence: [], checkedAt: 1 },
    allowBash: false,
    mergedAt: null,
    mergedCommit: null,
    ...patch,
  };
}

test("正常退出只是'交接完成'，不代表活干对了", () => {
  const result = toWorkerHandleResult(viewOf({ status: "exited" }));
  assert.equal(result.ok, true);
  assert.equal(result.crashed, undefined);
});

test("崩溃标 crashed：让 driver 走'不扣 attempt'那条分支", () => {
  const result = toWorkerHandleResult(viewOf({ status: "crashed", error: "spawn ENOENT" }));
  assert.equal(result.ok, false);
  assert.equal(result.crashed, true);
  assert.match(result.error ?? "", /ENOENT/);
});

test("超时把 running 快照交回来时不许标 crashed —— 它可能还活着", () => {
  for (const status of ["starting", "running"] as const) {
    const result = toWorkerHandleResult(viewOf({ status }));
    assert.equal(result.ok, false);
    assert.notEqual(result.crashed, true, `${status} 不该被当成崩溃`);
    assert.match(result.error ?? "", /超时/);
  }
});

test("被停止算普通失败，不是崩溃", () => {
  for (const status of ["stopping", "stopped"] as const) {
    const result = toWorkerHandleResult(viewOf({ status }));
    assert.equal(result.ok, false);
    assert.notEqual(result.crashed, true);
  }
});

test("记录消失按普通失败重派，不冒充崩溃", () => {
  const result = toWorkerHandleResult(null);
  assert.equal(result.ok, false);
  assert.notEqual(result.crashed, true);
  assert.match(result.error ?? "", /记录消失/);
});

function fakeGitFor(registered: string | null, branch: string, addCode = 0): GitLike {
  return async (args) => {
    if (args[0] === "rev-parse") return { code: 0, stdout: "", stderr: "" };
    if (args[0] === "worktree" && args[1] === "prune") return { code: 0, stdout: "", stderr: "" };
    if (args[0] === "worktree" && args[1] === "list") {
      const stdout = registered ? `worktree ${registered}\nHEAD abc\nbranch refs/heads/${branch}\n\n` : "";
      return { code: 0, stdout, stderr: "" };
    }
    if (args[0] === "worktree" && args[1] === "add") {
      return { code: addCode, stdout: "", stderr: addCode === 0 ? "" : "fatal: no worktree for you" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
}

test("项目级验收跑在 integration 工作树里，不在主 checkout", async () => {
  const root = mkdtempSync(join(tmpdir(), "piforge-iv-"));
  try {
    const worktree = join(root, "integration-proj");
    const seen: string[] = [];
    const verify = createIntegrationVerify({
      cwd: "/repo",
      projectId: "proj",
      integrationRoot: root,
      git: fakeGitFor(worktree, "integration/proj"),
      run: async (_argv, cwd) => {
        seen.push(cwd);
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      },
    });

    const result = await verify(["npm run verify -- --full"]);
    assert.equal(result.ok, true);
    assert.deepEqual(seen, [worktree], "全量只在 integration 工作树上跑");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("拿不到 integration 工作树就报 rejected，不假装通过", async () => {
  const root = mkdtempSync(join(tmpdir(), "piforge-iv-miss-"));
  try {
    let ran = false;
    const verify = createIntegrationVerify({
      cwd: "/repo",
      projectId: "proj",
      integrationRoot: root,
      // 没有已注册的树、add 也失败 -> 真的拿不到工作树
      git: fakeGitFor(null, "integration/proj", 1),
      run: async () => {
        ran = true;
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      },
    });
    const result = await verify(["npm run verify -- --full"]);
    assert.equal(result.ok, false);
    assert.equal(ran, false);
    assert.ok(result.rejected);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("用量回传：token 记 input+cacheRead+output，成本记美元", () => {
  const result = toWorkerHandleResult(
    viewOf({ status: "exited", usage: { input: 1000, cacheRead: 40_000, output: 500, cost: 0.42 } }),
  );
  // 只记 output 会把一次 40k 缓存的展开记成几百 token，预算永远耗不完
  assert.equal(result.tokensUsed, 41_500);
  assert.equal(result.usdSpent, 0.42);
});

test("没有用量回传时不许编造 0 —— 0 会让预算永远不耗", () => {
  const result = toWorkerHandleResult(viewOf({ status: "exited" }));
  assert.equal(result.tokensUsed, undefined);
  assert.equal(result.usdSpent, undefined);
});

test("崩溃也要报用量：token 已经花出去了", () => {
  const result = toWorkerHandleResult(
    viewOf({ status: "crashed", error: "boom", usage: { input: 10, cacheRead: 0, output: 5, cost: 0 } }),
  );
  assert.equal(result.crashed, true);
  assert.equal(result.tokensUsed, 15);
  assert.equal(result.usdSpent, undefined, "成本为 0 时不要塞一个 0 进美元预算");
});
