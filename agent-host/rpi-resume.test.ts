import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRpiModeArgs } from "./runtimes/rpi-protocol.ts";
import {
  createRpiSession,
  findRpiSessionFile,
  readRpiMessages,
  closeRpiSession,
} from "./rpi-sessions.ts";
import type { AgentRuntimeHost } from "./runtimes/agent-runtime.ts";

/**
 * 重新打开一场 rpi 对话要成立的两件事：
 *   1. 会话 id 固定（--session-id），磁盘上的文件能被按 id 找回来；
 *   2. 历史能从上游 get_messages 取回（rpi 没有 pi 那种 session 文件读取）。
 */

test("buildRpiModeArgs：固定 id + 接回落盘文件", () => {
  const args = buildRpiModeArgs({
    sessionDir: "C:/sessions",
    sessionId: "rpi-abc",
    resumePath: "C:/sessions/--D--Pi--/2026-12-03_x_rpi-abc.jsonl",
  });
  // `--mode rpc` 的具体写法由 RPI_MODE_RPC_ARGS 决定，这里只钉住"确实是 rpc 模式"。
  assert.ok(args.includes("--mode"));
  assert.ok(args.includes("rpc"));
  assert.equal(args[args.indexOf("--session-dir") + 1], "C:/sessions");
  assert.equal(args[args.indexOf("--session-id") + 1], "rpi-abc");
  assert.equal(
    args[args.indexOf("--session") + 1],
    "C:/sessions/--D--Pi--/2026-12-03_x_rpi-abc.jsonl",
  );
});

test("findRpiSessionFile：按 id 在 cwd 子目录里找，找不到就是 null", () => {
  const root = mkdtempSync(join(tmpdir(), "rpi-resume-"));
  try {
    assert.equal(findRpiSessionFile(root, "rpi-abc"), null);
    const cwdDir = join(root, "--D--Pi--");
    mkdirSync(cwdDir, { recursive: true });
    const file = join(cwdDir, "2026-12-03T00-00-00-000Z_rpi-abc.jsonl");
    writeFileSync(file, "{}\n");
    writeFileSync(join(cwdDir, "2026-12-03T00-00-00-000Z_rpi-abc.jsonl.progress.jsonl"), "{}\n");
    assert.equal(findRpiSessionFile(root, "rpi-abc"), file);
    assert.equal(findRpiSessionFile(root, "rpi-other"), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("readRpiMessages：历史从上游 get_messages 取回", async () => {
  const messages = [
    { kind: "user", role: "user", content: "你好", timestamp: 1 },
    { kind: "assistant", role: "assistant", content: "在", timestamp: 2 },
  ];
  const host: AgentRuntimeHost = {
    id: "rpi",
    start: async () => {},
    createSession: async () => ({
      runtimeId: "rpi",
      sessionId: "resume",
      capabilities: new Set(["prompt", "abort", "events"] as const),
      sdk: null,
      sendPrompt: async () => {},
      abort: async () => {},
      onEvent: () => () => {},
      getMessages: async () => ({ messages }),
      dispose: async () => {},
    }),
    dispose: async () => {},
  };

  const view = await createRpiSession({ cwd: "/tmp/project", sessionId: "resume", host });
  assert.equal(view.sessionId, "resume");
  // 注入的 host 不落盘：path 必须是显式的 null，不能猜一个假路径。
  assert.equal(view.path, null);
  assert.deepEqual(await readRpiMessages("resume", 10), { messages });
  await closeRpiSession("resume");
});
