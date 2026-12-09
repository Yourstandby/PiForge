import test from "node:test";
import assert from "node:assert/strict";
import { finishSoloLane } from "./collab-solo.ts";
import type { RunnerExec } from "./neutral-runner.ts";

interface Call { command: string; args: string[]; cwd: string }

function fakeExec(options: { numstat?: string; verifyCode?: number } = {}): { exec: RunnerExec; calls: Call[] } {
  const calls: Call[] = [];
  const exec: RunnerExec = async (command, args, opts) => {
    calls.push({ command, args: [...args], cwd: opts.cwd });
    if (command === "git" && args[0] === "show") return { code: 0, stdout: options.numstat ?? "5\t1\tlib/a.ts\n", stderr: "" };
    if (command === "git") return { code: 0, stdout: "", stderr: "" };
    return { code: options.verifyCode ?? 0, stdout: "", stderr: options.verifyCode ? "boom" : "" };
  };
  return { exec, calls };
}

function recorder() {
  const posts: Array<{ text: string; refs: string[]; summary: string }> = [];
  return {
    posts,
    writeBoard: (text: string, refs: string[], summary: string) => posts.push({ text, refs, summary }),
  };
}

test("绿了才收：三段齐全，出处是 solo:<sha>", async () => {
  const { exec, calls } = fakeExec();
  const board = recorder();
  const result = await finishSoloLane({
    sessionId: "s1",
    repo: "/repo",
    sha: "abc1234",
    exec,
    writeBoard: board.writeBoard,
    now: (() => { let t = 0; return () => (t += 10); })(),
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.ref, "solo:abc1234");
  assert.equal(board.posts.length, 1);
  assert.deepEqual(board.posts[0]!.refs, ["solo:abc1234", "mode:solo"]);
  assert.match(board.posts[0]!.text, /机械段/);
  const verifyCall = calls.find((call) => call.command === "node");
  assert.ok(verifyCall, "必须在工作树里跑 verify");
  assert.match(verifyCall!.cwd, /pi-verify-s1-abc1234/);
});

test("verify 红了就拒收，并在板上写明为什么", async () => {
  const { exec } = fakeExec({ verifyCode: 1 });
  const board = recorder();
  const result = await finishSoloLane({ sessionId: "s2", repo: "/repo", sha: "deadbee", exec, writeBoard: board.writeBoard });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.reason, "failed-verify");
  assert.deepEqual(board.posts[0]!.refs, ["solo-blocked", "reason:failed-verify"]);
});

test("自述越界：拒收，不把「说的是 A 改的是 B」写进主线", async () => {
  const { exec } = fakeExec();
  const board = recorder();
  const result = await finishSoloLane({
    sessionId: "s3",
    repo: "/repo",
    sha: "abc1234",
    exec,
    narrative: { files: ["lib/zzz.ts"] },
    writeBoard: board.writeBoard,
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.reason, "scope-mismatch");
});

test("红着也要收时：正文里必须写明红色", async () => {
  const { exec } = fakeExec({ verifyCode: 2 });
  const board = recorder();
  const result = await finishSoloLane({
    sessionId: "s4",
    repo: "/repo",
    sha: "abc1234",
    exec,
    allowRedVerify: true,
    writeBoard: board.writeBoard,
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.redVerify, true);
  assert.match(board.posts[0]!.text, /红色/);
});
