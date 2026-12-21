/**
 * 结构护栏：「撤回」按钮不能被悄悄去掉或降级成"只删对话不算文件"。
 *
 * 钉住三件事：
 *   1. 按钮只在用户消息上出现（撤回提问 = 连同回答/工具结果一起收回）；
 *   2. 撤回走的是 leaf 回退（planRetract），不是物理删 JSONL；
 *   3. 撤回后必须留一个「撤销」入口 —— 没有撤销的破坏性操作不允许上线。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const transcript = readFileSync(join(process.cwd(), "components/Transcript.tsx"), "utf8");
const surface = readFileSync(join(process.cwd(), "components/ChatSurface.tsx"), "utf8");

test("撤回按钮只挂在用户消息上，并且跑着的时候禁用", () => {
  assert.equal(
    transcript.includes('turn.role === "user" && !turn.systemNote;'),
    true,
    "canRetract 必须限定用户消息",
  );
  assert.equal(transcript.includes("transcript.retractFromHere"), true);
  assert.equal(transcript.includes("disabled={busy || retracting}"), true);
  // memo 比较里要带上撤回回调与进行中标记，否则按钮会卡在旧状态。
  assert.equal(transcript.includes("if (prev.onRetract !== next.onRetract) return false;"), true);
  assert.equal(transcript.includes("if (prev.retracting !== next.retracting) return false;"), true);
});

test("撤回 = 移 leaf（不删文件），并且提供撤销落点", () => {
  // 分支树懒加载：撤回前必须现取一次，不能拿可能为空/过期的 chat.branches 去算计划。
  assert.equal(surface.includes("planRetract(nodes, entryId)"), true);
  assert.equal(surface.includes("await chat.loadBranches(sid)"), true);
  assert.equal(surface.includes("restoreLeafId"), true);
  assert.equal(surface.includes("handleUndoRetract"), true);
  assert.equal(surface.includes('data-retract-notice="true"'), true);
  // 切会话后旧会话的 leaf 不再是撤销目标。
  assert.equal(surface.includes("setRetractNotice(null);"), true);
});

test("回滚文件：只有拍到快照才给入口，并且必须经过确认框", () => {
  // 没有可回滚来源就别显示按钮：点了什么都不会发生的入口比没有更糟。
  assert.equal(surface.includes("retractNotice.canRollback &&"), true);
  assert.equal(surface.includes("fetchCheckpointDiff("), true);
  // leafId 精确匹配会因 system entry 错位，必须带上祖先链兜底。
  assert.equal(surface.includes("fetchRollbackForLeaf(sid, plan.leafId, chain)"), true);
  // 真正动文件前必须走 dry-run → 确认框 → apply 三步。
  assert.equal(surface.includes("handleOpenFileRollback"), true);
  assert.equal(surface.includes("handleConfirmFileRollback"), true);
  assert.equal(surface.includes('ariaLabelledBy="file-rollback-title"'), true);
  // 快照改由宿主在 before_agent_start 用权威 leaf 拍，不再依赖客户端懒加载的分支状态。
  assert.equal(
    readFileSync(join(process.cwd(), "agent-host/desktop-file-write-extension.ts"), "utf8").includes("before_agent_start"),
    true,
  );
});

test("回滚可撤销：回滚前先拍现场，提示条上给「撤销回滚」", () => {
  // 客户端只认 pre-restore 快照做撤销；turn 快照用掉后按钮就该消失。
  assert.equal(surface.includes("undoCheckpointRestore("), true);
  assert.equal(surface.includes("handleUndoRollback"), true);
  assert.equal(surface.includes("rollbackUndo: result.undo"), true);
  assert.equal(surface.includes("retractNotice.rollbackUndo &&"), true);
  // 回滚一落地，本轮的 turn 快照就用掉了，别留一个点了没反应的入口。
  assert.equal(surface.includes("checkpoint: null, rollbackUndo: result.undo"), true);
});


