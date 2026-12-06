/**
 * 人审门的批复动作 —— 工具、面板按钮、RPC 三处共用这一份。
 *
 * 为什么必须只有一份：批准会改计划（verified），打回会改两处（反馈账本 + 重新武装）。
 * 两条路径各写一遍，迟早出现"从面板批了是 verified、从对话批了不是"这种最难查的分叉。
 *
 * 权限边界：cwd 由调用方给（UI 知道自己在哪个会话），所以这里先确认它真的是一个
 * loop 项目（`.pi/project.json` 存在），不让一个手滑的路径把别的仓库的 .pi 改掉。
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadProjectPlan, markVerified, rearmForCapability, saveProjectPlan } from "./project-plan.ts";
import { decideApproval } from "./approval-gate.ts";
import { appendFeedback } from "./feedback-ledger.ts";

export type LoopDecision = "approve" | "reject";

export interface LoopDecisionInput {
  taskId: string;
  decision: LoopDecision;
  /** reject 必填：要改什么。会进反馈账本，下一次派活带上。 */
  feedback?: string;
}

export type LoopDecisionResult =
  | { ok: true; text: string; taskId: string; decision: LoopDecision; wasPending: boolean }
  | { ok: false; code: string; reason: string };

const TASK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function decideLoopTask(cwd: string, input: LoopDecisionInput): LoopDecisionResult {
  if (!cwd || !existsSync(join(cwd, ".pi", "project.json"))) {
    return { ok: false, code: "E_NO_PLAN", reason: "这个目录没有 loop 计划（.pi/project.json 不存在）" };
  }
  if (!TASK_ID_PATTERN.test(input.taskId)) {
    return { ok: false, code: "E_INVALID_TASK_ID", reason: "任务 id 不合法：" + input.taskId };
  }
  const loaded = loadProjectPlan(cwd);
  if (!loaded || !loaded.ok) {
    return { ok: false, code: "E_PLAN_INVALID", reason: "计划不可用，先修好 .pi/project.json" };
  }
  if (!loaded.plan.nodes.some((node) => node.taskId === input.taskId)) {
    return { ok: false, code: "E_NO_TASK", reason: "计划里没有这个任务：" + input.taskId };
  }

  const decided = decideApproval(cwd, input.taskId, input.decision, input.feedback);
  if (!decided.ok) {
    return { ok: false, code: "E_REJECT_REASON", reason: decided.reason };
  }

  if (input.decision === "approve") {
    saveProjectPlan(cwd, markVerified(loaded.plan, input.taskId));
    return {
      ok: true,
      taskId: input.taskId,
      decision: "approve",
      wasPending: decided.wasPending,
      text:
        "已批准 " + input.taskId + "，标记为完成。" +
        (decided.wasPending ? "" : "（当时没有挂起请求，按提前批复处理）"),
    };
  }

  const feedback = (input.feedback ?? "").trim();
  appendFeedback(cwd, input.taskId, { source: "human", text: feedback });
  saveProjectPlan(cwd, rearmForCapability(loaded.plan, input.taskId));
  return {
    ok: true,
    taskId: input.taskId,
    decision: "reject",
    wasPending: decided.wasPending,
    text: "已打回 " + input.taskId + "：" + feedback + "\n下次 loop_run 会带着这条意见重派（不扣 attempt）。",
  };
}
