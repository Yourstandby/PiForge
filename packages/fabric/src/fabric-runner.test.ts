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
