/**
 * bg-task runner 的实例隔离：多个 runner 共用同一个 `.pi-tasks/` 时 id 不能撞。
 *
 * 真实场景：主会话与 subagent 会话各有一个 runner，tasksDir 都是 `<cwd>/.pi-tasks`；
 * 如果 id 只按实例内 seq 递增，第二个会话的第 1 个任务就会覆盖第一个会话的
 * `1.meta.json` / `1.log`，面板上还会显示成同一条。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BgRunner } from "../pi-extensions/bg-task/runner.ts";
import { isValidBgTaskId, listBgTasks } from "../lib/bg-tasks.ts";

const CMD = 'node -e "process.exit(0)"';

function waitFor(predicate: () => boolean, label: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() > deadline) return reject(new Error(`timeout: ${label}`));
      setTimeout(tick, 50);
    };
    tick();
  });
}

test("two runners sharing one .pi-tasks directory never collide on ids", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-bg-runner-"));
  const tasksDir = join(cwd, ".pi-tasks");
  const runners = [
    new BgRunner({ tasksDir, onEvent: () => {} }),
    new BgRunner({ tasksDir, onEvent: () => {} }),
  ];
  try {
    const first = runners[0].submit({
      cmd: CMD,
      mode: "ro",
      cwd,
      label: "a",
      timeoutS: 60,
      tailLines: 20,
      retries: 0,
    });
    const second = runners[1].submit({
      cmd: CMD,
      mode: "ro",
      cwd,
      label: "b",
      timeoutS: 60,
      tailLines: 20,
      retries: 0,
    });

    assert.notEqual(first.id, second.id, "ids must differ across runner instances");
    // 面板侧的白名单必须接受这个 id 形状（lib/bg-tasks.ts）。
    assert.equal(isValidBgTaskId(first.id), true);
    assert.equal(isValidBgTaskId(second.id), true);

    await waitFor(
      () => listBgTasks(cwd).filter((task) => task.state === "done").length === 2,
      "both tasks done",
    );
    const listed = listBgTasks(cwd);
    assert.equal(listed.length, 2, "both meta files must survive on disk");
    const metaFiles = readdirSync(tasksDir).filter((name) => name.endsWith(".meta.json"));
    assert.equal(metaFiles.length, 2);
    const logFiles = readdirSync(tasksDir).filter((name) => name.endsWith(".log"));
    assert.equal(logFiles.length, 2);
  } finally {
    rmSync(cwd, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test("Windows 上命令前垫 chcp 65001：cmd 的 GBK 输出不会再被读成 U+FFFD", async () => {
	const { shellCommandFor, WIN_UTF8_PREFIX } = await import("../pi-extensions/bg-task/runner.ts");
	assert.ok(WIN_UTF8_PREFIX.startsWith("chcp 65001"));
	// 必须用 && 串起来：切代码页只对之后再启动的进程生效
	assert.equal(shellCommandFor("npm test", "win32"), "chcp 65001>nul && npm test");
	assert.equal(shellCommandFor("npm test", "darwin"), "npm test");
	assert.equal(shellCommandFor("npm test", "linux"), "npm test");
});
