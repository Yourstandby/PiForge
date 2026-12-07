import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "./sdk-adapter.ts";
import {
  EXTERNALIZED_MARKER,
  externalizeToolResults,
  isExternalizedPlaceholder,
  readExternalized,
} from "./context-externalize.ts";

function toolResult(manager: SessionManager, text: string) {
  return manager.appendMessage({
    role: "toolResult",
    toolCallId: `c${Math.random().toString(16).slice(2)}`,
    toolName: "bash",
    content: [{ type: "text", text }],
    timestamp: Date.now(),
  } as never);
}

function setup(rounds: number, chars: number) {
  const dir = mkdtempSync(join(tmpdir(), "ctx-ext-"));
  const manager = SessionManager.inMemory(dir);
  const ids: string[] = [];
  for (let i = 0; i < rounds; i += 1) {
    manager.appendMessage({ role: "user", content: [{ type: "text", text: `q${i}` }], timestamp: Date.now() });
    ids.push(toolResult(manager, `r${i}` + "x".repeat(chars)));
  }
  return { dir, manager, ids, storeDir: join(dir, "ctx") };
}

test("大工具结果被外置：正文落盘、投影里只剩占位符", () => {
  const { manager, ids, storeDir } = setup(5, 2000);
  const result = externalizeToolResults(manager, { storeDir, minChars: 1000, keepRecent: 2 });
  assert.equal(result.refs.length, 3);
  assert.equal(result.refs[0].targetId, ids[0]);

  const projected = JSON.stringify((manager as unknown as { buildSessionContext(): unknown }).buildSessionContext());
  assert.ok(projected.includes(EXTERNALIZED_MARKER), "投影里应出现占位符");
  // 被外置的那三条（r0/r1/r2）原文必须从模型上下文里消失；
  // 最近 keepRecent=2 条（r3/r4）仍保留，所以不能笼统断言"没有长串 x"。
  assert.equal(projected.includes("r0xxx"), false, "已外置条目的原文不应再出现在模型上下文里");
  assert.ok(projected.includes("r4xxx"), "最近 keepRecent 条必须原样保留");

  const restored = readExternalized(storeDir, result.refs[0].sha);
  assert.ok(restored?.startsWith("r0xxx"), "原文必须能原样读回");
  assert.equal(restored?.length, result.refs[0].chars);
});

test("幂等：第二次调用不再外置任何条目", () => {
  const { manager, storeDir } = setup(5, 2000);
  externalizeToolResults(manager, { storeDir, minChars: 1000, keepRecent: 2 });
  const second = externalizeToolResults(manager, { storeDir, minChars: 1000, keepRecent: 2 });
  assert.equal(second.refs.length, 0);
});

test("最近 keepRecent 条留在上下文里（当前轮的工作集不能被掏空）", () => {
  const { manager, ids, storeDir } = setup(4, 2000);
  externalizeToolResults(manager, { storeDir, minChars: 1000, keepRecent: 2 });
  const branch = manager.getBranch() as unknown as Array<{ id?: string; type?: string; targetId?: string }>;
  const edited = new Set(branch.filter((e) => e.type === "context_edit").map((e) => e.targetId));
  assert.equal(edited.has(ids[2]), false);
  assert.equal(edited.has(ids[3]), false);
});

test("低于阈值的工具结果不动", () => {
  const { manager, storeDir } = setup(3, 100);
  const result = externalizeToolResults(manager, { storeDir, minChars: 1000, keepRecent: 0 });
  assert.equal(result.refs.length, 0);
});

test("混了图片的工具结果不外置（外置会丢二进制）", () => {
  const dir = mkdtempSync(join(tmpdir(), "ctx-ext-img-"));
  const manager = SessionManager.inMemory(dir);
  manager.appendMessage({
    role: "toolResult",
    toolCallId: "c1",
    toolName: "read",
    content: [{ type: "text", text: "x".repeat(5000) }, { type: "image", data: "AAA", mimeType: "image/png" }],
    timestamp: Date.now(),
  } as never);
  const result = externalizeToolResults(manager, { storeDir: join(dir, "ctx"), minChars: 1000, keepRecent: 0 });
  assert.equal(result.refs.length, 0);
});

test("同一份正文只落一个文件（按 sha 去重）", () => {
  const dir = mkdtempSync(join(tmpdir(), "ctx-ext-dup-"));
  const manager = SessionManager.inMemory(dir);
  const body = "y".repeat(3000);
  toolResult(manager, body);
  toolResult(manager, body);
  const storeDir = join(dir, "ctx");
  const result = externalizeToolResults(manager, { storeDir, minChars: 1000, keepRecent: 0 });
  assert.equal(result.refs.length, 2);
  assert.equal(result.refs[0].sha, result.refs[1].sha);
  assert.equal(readdirSync(storeDir).length, 1);
});

test("占位符自识别，不会把占位符当成原文再外置一次", () => {
  const text = "[pi-externalized 100 字符 → /tmp/x.txt] 原文完整保留在磁盘，需要时用 read 打开该文件。";
  assert.equal(isExternalizedPlaceholder(text), true);
  assert.equal(isExternalizedPlaceholder("正常输出"), false);
});

test("外置不可逆：再跑一次投影逐字节不变（cacheRead 前缀稳定性）", () => {
  const { manager, storeDir } = setup(5, 2000);
  const project = () => JSON.stringify((manager as unknown as { buildSessionContext(): unknown }).buildSessionContext());
  externalizeToolResults(manager, { storeDir, minChars: 1000, keepRecent: 2 });
  const first = project();
  const again = externalizeToolResults(manager, { storeDir, minChars: 1000, keepRecent: 2 });
  assert.equal(again.refs.length, 0, "第二次不应再外置任何条目");
  assert.equal(project(), first, "投影必须逐字节一致，否则 cacheRead 全部失效");
});
