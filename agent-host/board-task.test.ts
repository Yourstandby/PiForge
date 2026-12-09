import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mirrorUserPrompt } from "./board-task.ts";
import { collabBoardPath, getCollabBoard } from "./collab-board.ts";

const SID = "session-user-mirror";

function tmpAgentDir(): string {
  return mkdtempSync(join(tmpdir(), "board-task-"));
}

/** 先让黑板文件存在（模拟"这个会话已经在用协作面板"）。 */
function withBoard(agentDir: string): void {
  getCollabBoard(agentDir, SID).post({
    author: { id: "user:" + SID, name: "你", role: "user" },
    kind: "note",
    text: "开场",
  });
}

test("人派的话写成一条 user 角色的 task 记录", () => {
  const agentDir = tmpAgentDir();
  withBoard(agentDir);
  assert.equal(mirrorUserPrompt({ sessionId: SID, text: "改一下登录页的错误提示", agentDir }), "posted");
  const entries = getCollabBoard(agentDir, SID).read({ limit: 10 }).entries;
  const task = entries.filter((entry) => entry.kind === "task");
  assert.equal(task.length, 1);
  assert.equal(task[0].author.role, "user");
  assert.equal(task[0].text, "改一下登录页的错误提示");
  assert.ok(task[0].summary, "摘要要有：流里只渲染这一行");
});

test("同一句话 2 分钟内不重复写（重发 / 重试撞上它）", () => {
  const agentDir = tmpAgentDir();
  withBoard(agentDir);
  /* at 由黑板用真实墙钟写，now 必须同源；否则差值是几十年，判重窗口永远判不出来。 */
  const now = Date.now();
  assert.equal(mirrorUserPrompt({ sessionId: SID, text: "跑一遍测试", agentDir, now }), "posted");
  assert.equal(mirrorUserPrompt({ sessionId: SID, text: "跑一遍测试", agentDir, now: now + 30_000 }), "skipped-duplicate");
  /* 换行与标点变形的同一句话也算重复。 */
  assert.equal(mirrorUserPrompt({ sessionId: SID, text: "跑一遍测试。", agentDir, now: now + 31_000 }), "skipped-duplicate");
  /* 窗口外是新的活：人过一会儿又让跑一次，本来就该再记一条。 */
  assert.equal(mirrorUserPrompt({ sessionId: SID, text: "跑一遍测试", agentDir, now: now + 3 * 60_000 }), "posted");
});

test("斜杠命令与寒暄不写板", () => {
  const agentDir = tmpAgentDir();
  withBoard(agentDir);
  assert.equal(mirrorUserPrompt({ sessionId: SID, text: "/clear", agentDir }), "skipped-command");
  assert.equal(mirrorUserPrompt({ sessionId: SID, text: "继续", agentDir }), "skipped-trivial");
  assert.equal(mirrorUserPrompt({ sessionId: SID, text: "  ", agentDir }), "skipped-empty");
  const entries = getCollabBoard(agentDir, SID).read({ limit: 10 }).entries;
  assert.equal(entries.filter((entry) => entry.kind === "task").length, 0);
});

test("协作面板的派活包装不进板（任务流里不该长出机器指令）", () => {
  const agentDir = tmpAgentDir();
  withBoard(agentDir);
  const wrapper =
    "【协作黑板】人问了一句，直接回答。#12 [note] 提交 github 要求：先结论（≤3 句），有必要再用 board read 取上下文。答完不必再回帖——Host 会把本轮结论镜像进黑板。不要拆解任务、不要 spawn_agent。";
  assert.equal(mirrorUserPrompt({ sessionId: SID, text: wrapper, agentDir }), "skipped-dispatch");
  /* 抬头被去掉、只剩要求句：同样认作包装。 */
  assert.equal(
    mirrorUserPrompt({ sessionId: SID, text: "#19 提交 github 不要拆解任务、不要 spawn_agent", agentDir }),
    "skipped-dispatch",
  );
  const task = getCollabBoard(agentDir, SID).read({ limit: 10 }).entries.filter((entry) => entry.kind === "task");
  assert.equal(task.length, 0);
  /* 人真的派活仍然写板：包装被拦，不该顺手把正常的话也拦了。 */
  assert.equal(mirrorUserPrompt({ sessionId: SID, text: "提交 github", agentDir }), "posted");
});

test("从没用过黑板的会话：不创建文件（打开普通会话不该多出黑板）", () => {
  const agentDir = tmpAgentDir();
  assert.equal(mirrorUserPrompt({ sessionId: SID, text: "帮我看看这个报错", agentDir }), "skipped-no-board");
  assert.equal(existsSync(collabBoardPath(agentDir, SID)), false);
});

test("PIFORGE_BOARD_MIRROR=0 时整体关掉", () => {
  const agentDir = tmpAgentDir();
  withBoard(agentDir);
  const previous = process.env.PIFORGE_BOARD_MIRROR;
  process.env.PIFORGE_BOARD_MIRROR = "0";
  try {
    assert.equal(mirrorUserPrompt({ sessionId: SID, text: "写点什么", agentDir }), "skipped-empty");
  } finally {
    if (previous === undefined) delete process.env.PIFORGE_BOARD_MIRROR;
    else process.env.PIFORGE_BOARD_MIRROR = previous;
  }
});
