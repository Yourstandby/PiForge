import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  invalidateRpiSessionIndex,
  readRpiSessionInfoFromDisk,
  scanRpiSessionFiles,
} from "./rpi-session-index.ts";

function fixture(): { root: string; session: string; journal: string; slugDir: string } {
  const root = mkdtempSync(join(tmpdir(), "piforge-rpi-index-"));
  const slugDir = join(root, "--D--proj--");
  mkdirSync(slugDir);
  const session = join(slugDir, "2026-12-03T00-52-55-716Z_rpi-abc.jsonl");
  writeFileSync(
    session,
    [
      JSON.stringify({
        kind: "header",
        version: 4,
        id: "rpi-abc",
        createdAt: 1796259175716,
        cwd: "D:\\proj",
      }),
      JSON.stringify({
        kind: "record",
        type: "operation_started",
        id: "r1",
        intent: { kind: "run" },
      }),
      JSON.stringify({
        kind: "entry",
        type: "message",
        id: "e1",
        message: { kind: "user", role: "user", content: "把会话索引补上", timestamp: 1 },
      }),
      JSON.stringify({
        kind: "entry",
        type: "message",
        id: "e2",
        message: {
          kind: "assistant",
          role: "assistant",
          content: [{ type: "text", text: "好" }],
          timestamp: 2,
        },
      }),
      JSON.stringify({
        kind: "entry",
        type: "message",
        id: "e3",
        message: { kind: "user", role: "user", content: "第二句", timestamp: 3 },
      }),
    ].join("\n"),
  );
  // 边件的帧日志：不能当成会话
  const journal = join(root, "rpi-abc.jsonl");
  writeFileSync(journal, JSON.stringify({ type: "ready", protocol: "rpi" }));
  return { root, session, journal, slugDir };
}

test("扫描只认 <时间戳>_<id>.jsonl，边件帧日志不进索引", async () => {
  const { root, session, slugDir } = fixture();
  invalidateRpiSessionIndex();
  const files = await scanRpiSessionFiles(root);
  assert.deepEqual(files.map((f) => f.path), [session]);
  assert.equal(files[0]!.path.startsWith(slugDir), true);
});

test("v4 会话解析成 SessionInfo：id / cwd / 用户消息数 / 首句", async () => {
  const { root } = fixture();
  const [ref] = await scanRpiSessionFiles(root);
  const info = await readRpiSessionInfoFromDisk(ref!);
  assert.ok(info);
  assert.equal(info.id, "rpi-abc");
  assert.equal(info.cwd, "D:\\proj");
  assert.equal(info.messageCount, 2); // 只数 user，assistant 不算「对话次数」
  assert.equal(info.firstMessage, "把会话索引补上");
  assert.equal(info.runtime, "rpi");
  assert.equal(new Date(info.created).getTime(), 1796259175716);
});

test("帧日志（ready 帧）当会话解析时返回 null，不会产出假会话", async () => {
  const { journal } = fixture();
  const info = await readRpiSessionInfoFromDisk({
    path: journal,
    mtimeMs: Date.now(),
    size: 10,
  });
  assert.equal(info, null);
});

test("目录不存在时返回空数组，不抛错", async () => {
  const files = await scanRpiSessionFiles(join(tmpdir(), "piforge-rpi-index-missing-xyz"));
  assert.deepEqual(files, []);
});
