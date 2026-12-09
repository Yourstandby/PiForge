import test from "node:test";
import assert from "node:assert/strict";
import { collectDiffStat, parseNumstat, runNeutralVerify, type RunnerExec } from "./neutral-runner.ts";

interface Call { command: string; args: string[]; cwd: string }

function fakeExec(reply: (call: Call) => { code?: number; stdout?: string; stderr?: string }): { exec: RunnerExec; calls: Call[] } {
  const calls: Call[] = [];
  const exec: RunnerExec = async (command, args, options) => {
    const call = { command, args, cwd: options.cwd };
    calls.push(call);
    const outcome = reply(call);
    return { code: outcome.code ?? 0, stdout: outcome.stdout ?? "", stderr: outcome.stderr ?? "" };
  };
  return { exec, calls };
}

test("numstat 解析：二进制文件的 - 不能当 0 算成没改动", () => {
  const stat = parseNumstat("12\t3\tlib/a.ts\n-\t-\tpublic/logo.png\n");
  assert.deepEqual(stat.files, ["lib/a.ts", "public/logo.png"]);
  assert.equal(stat.insertions, 12);
  assert.equal(stat.deletions, 3);
});

test("改动集从 git 取，不从模型自述取", async () => {
  const { exec, calls } = fakeExec(() => ({ stdout: "1\t0\tlib/a.ts\n" }));
  const stat = await collectDiffStat(exec, "/repo", "abc123");
  assert.deepEqual(stat.files, ["lib/a.ts"]);
  assert.deepEqual(calls[0]!.args, ["show", "--numstat", "--format=", "abc123"]);
});

test("verify 在 detached worktree 上跑，跑完必须删掉", async () => {
  const { exec, calls } = fakeExec(() => ({ code: 0 }));
  const result = await runNeutralVerify({
    repo: "/repo",
    sha: "abc123",
    command: "node",
    args: ["scripts/verify.mjs", "--fast"],
    worktreePath: "/tmp/wt-abc123",
    exec,
    now: (() => { let t = 0; return () => (t += 100); })(),
  });
  assert.equal(result.ok, true);
  assert.equal(result.exitCode, 0);
  assert.equal(result.durationMs, 100);
  assert.equal(result.cleanup, "removed");
  assert.deepEqual(calls[0]!.args, ["worktree", "add", "--detach", "/tmp/wt-abc123", "abc123"]);
  assert.equal(calls[1]!.cwd, "/tmp/wt-abc123", "命令必须在工作树里跑，不是在 writer 的工作区");
  assert.deepEqual(calls[2]!.args, ["worktree", "remove", "--force", "/tmp/wt-abc123"]);
});

test("verify 红了：退出码照实返回，工作树照样删", async () => {
  const { exec, calls } = fakeExec((call) => (call.command === "npm" ? { code: 2, stderr: "boom" } : {}));
  const result = await runNeutralVerify({
    repo: "/repo",
    sha: "abc123",
    command: "npm",
    args: ["test"],
    worktreePath: "/tmp/wt",
    exec,
  });
  assert.equal(result.ok, false);
  assert.equal(result.exitCode, 2);
  assert.equal(result.failure, "verify-failed");
  assert.match(result.stderrTail ?? "", /boom/);
  assert.equal(calls.at(-1)!.args[0], "worktree");
});

test("worktree 都建不起来：不跑命令，理由说清楚", async () => {
  const { exec, calls } = fakeExec((call) => (call.args[0] === "worktree" && call.args[1] === "add" ? { code: 128, stderr: "bad sha" } : {}));
  const result = await runNeutralVerify({
    repo: "/repo",
    sha: "nope",
    command: "node",
    worktreePath: "/tmp/wt",
    exec,
  });
  assert.equal(result.ok, false);
  assert.equal(result.failure, "worktree-failed");
  assert.equal(calls.length, 1, "建不起来就别跑命令");
});

test("删不掉工作树要显式报出来：别悄悄留一堆 worktree", async () => {
  const { exec } = fakeExec((call) => (call.args[1] === "remove" ? { code: 1, stderr: "locked" } : {}));
  const result = await runNeutralVerify({
    repo: "/repo",
    sha: "abc123",
    command: "node",
    worktreePath: "/tmp/wt",
    exec,
  });
  assert.equal(result.cleanup, "failed");
  assert.equal(result.ok, false, "留了工作树就不算干净通过");
});
