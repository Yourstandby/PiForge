import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FABRIC_SUMMARY_CHARS,
  clampSummary,
  createScratchWorkspaceProvider,
  createSubagentRunner,
  extractFiles,
} from "./fabric-runner.ts";
import { createIdentity } from "./pairing.ts";
import { FabricDispatcher } from "./dispatcher.ts";

test("摘要截断：进对方上下文的必须短", () => {
  assert.equal(clampSummary("  ok  "), "ok");
  const long = "x".repeat(FABRIC_SUMMARY_CHARS + 100);
  const clamped = clampSummary(long);
  assert.equal(clamped.length, FABRIC_SUMMARY_CHARS);
  assert.ok(clamped.endsWith("…"));
});

test("只提取相对路径，绝对路径与 .. 一律丢掉", () => {
  const files = extractFiles(
    "改动：src/app.ts 和 components/Chat.tsx，另见 /etc/passwd 与 ../../secret.txt",
  );
  assert.deepEqual(files, ["src/app.ts", "components/Chat.tsx"]);
});

test("没有工作区提供者就拒绝执行：绝不在用户当前目录跑远程任务", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-fabric-runner-"));
  try {
    const runner = createSubagentRunner(dir, {
      spawn: async () => ({ ok: true, text: "never" }),
    });
    await assert.rejects(
      () =>
        runner.run({
          taskId: "aaaaaaaaaaaaaaaa",
          prompt: "x",
          workspaceHint: "",
          grant: "workspace-rw",
          tools: [],
          input: null,
          signal: new AbortController().signal,
          onProgress: () => undefined,
        }),
      /E_UNSUPPORTED/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("工具集只来自档位：对端申请什么都不加", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-fabric-runner-"));
  const seen: { tools: string[]; cwd: string }[] = [];
  try {
    const runner = createSubagentRunner(dir, {
      prepareWorkspace: createScratchWorkspaceProvider(dir),
      spawn: async (input) => {
        seen.push({ tools: input.tools, cwd: input.cwd });
        return { ok: true, text: "改好了 src/a.ts 与 src/b.ts" };
      },
    });
    const result = await runner.run({
      taskId: "bbbbbbbbbbbbbbbb",
      prompt: "修一下",
      workspaceHint: "repo",
      grant: "read-only",
      tools: ["bash", "edit"],
      input: null,
      signal: new AbortController().signal,
      onProgress: () => undefined,
    });
    assert.deepEqual(seen[0].tools, ["find", "grep", "ls", "read"]);
    assert.ok(seen[0].cwd.includes("bbbbbbbbbbbbbbbb"));
    assert.deepEqual(result.files, ["src/a.ts", "src/b.ts"]);
    assert.match(result.summary, /改好了/);
    assert.equal(result.exitCode, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("子会话失败时抛错，Dispatcher 会把任务记为 failed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-fabric-runner-"));
  try {
    const runner = createSubagentRunner(dir, {
      prepareWorkspace: createScratchWorkspaceProvider(dir),
      spawn: async () => ({ ok: false, text: "", error: "model overloaded" }),
    });
    const dispatcher = new FabricDispatcher({
      agentDir: dir,
      identity: createIdentity(),
      runner,
    });
    await dispatcher.handleInbound(
      "task.submit",
      { taskId: "cccccccccccccccc", prompt: "干点活", deadlineClass: "build" },
      { nodeId: "0123456789abcdef", grants: "workspace-rw" },
    );
    const startedAt = Date.now();
    while (dispatcher.inbound.get("cccccccccccccccc")?.state !== "failed") {
      if (Date.now() - startedAt > 3_000) throw new Error("任务没有落到 failed");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.match(dispatcher.inbound.get("cccccccccccccccc")?.error ?? "", /model overloaded/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("续跑：同一工作区 + 上一轮消息，TTL 到期才回收", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-fabric-continue-"));
  let cleanupCalls = 0;
  const seen: { history: readonly unknown[]; cwd: string; task: string }[] = [];
  let clock = 1_000_000;
  const input = {
    taskId: "1111111111111111",
    prompt: "改 A",
    workspaceHint: "",
    grant: "workspace-rw" as const,
    tools: [] as string[],
    input: null,
    signal: new AbortController().signal,
    onProgress: () => undefined,
  };
  try {
    const runner = createSubagentRunner(dir, {
      now: () => clock,
      sessionTtlMs: 10_000,
      prepareWorkspace: async ({ taskId }) => ({
        cwd: join(dir, taskId),
        cleanup: async () => {
          cleanupCalls += 1;
        },
      }),
      spawn: async (spawned) => {
        seen.push({ history: spawned.history ?? [], cwd: spawned.cwd, task: spawned.task });
        return {
          ok: true,
          text: "改好了 src/a.ts",
          messages: [
            ...(spawned.history ?? []),
            { role: "user", text: spawned.task },
            { role: "assistant", text: "本轮结论" },
          ],
        };
      },
    });
    const first = await runner.run({ ...input, continuable: true, sessionId: "aaaaaaaaaaaaaaaa" });
    assert.equal(first.sessionId, "aaaaaaaaaaaaaaaa");
    assert.equal(cleanupCalls, 0, "续跑会话不能在第一轮就清理工作区");

    clock += 5_000;
    const second = await runner.continue!({
      taskId: "2222222222222222",
      sessionId: "aaaaaaaaaaaaaaaa",
      prompt: "再改 B",
      grant: "workspace-rw",
      tools: [],
      input: null,
      signal: new AbortController().signal,
      onProgress: () => undefined,
    });
    assert.equal(seen.length, 2);
    assert.equal(seen[1].cwd, seen[0].cwd, "续跑必须复用同一个工作区");
    assert.equal(seen[1].history.length, 2, "上一轮的消息必须带回给下一轮");
    assert.match(seen[1].task, /续跑说明/);
    assert.ok(second.summary.includes("改好了"));

    const released = await runner.sweep!(clock + 10_001);
    assert.deepEqual(released, ["aaaaaaaaaaaaaaaa"]);
    assert.equal(cleanupCalls, 1);
    await assert.rejects(
      () =>
        runner.continue!({
          taskId: "3333333333333333",
          sessionId: "aaaaaaaaaaaaaaaa",
          prompt: "还能继续吗",
          grant: "workspace-rw",
          tools: [],
          input: null,
          signal: new AbortController().signal,
          onProgress: () => undefined,
        }),
      /E_NO_SESSION/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("一次性任务跑完立刻回收工作区（不占对端磁盘）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-fabric-once-"));
  let cleanupCalls = 0;
  try {
    const runner = createSubagentRunner(dir, {
      prepareWorkspace: async () => ({ cwd: dir, cleanup: async () => { cleanupCalls += 1; } }),
      spawn: async () => ({ ok: true, text: "done" }),
    });
    const result = await runner.run({
      taskId: "4444444444444444",
      prompt: "跑一遍",
      workspaceHint: "",
      grant: "read-only",
      tools: [],
      input: null,
      signal: new AbortController().signal,
      onProgress: () => undefined,
    });
    assert.equal(result.sessionId, null);
    assert.equal(cleanupCalls, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
