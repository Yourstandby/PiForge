/**
 * loop 事件 → 协作黑板的一行。
 *
 * 为什么映射放在纯函数里：UI 不该知道 loop 的内部事件形状，loop 也不该知道黑板
 * 怎么写。中间这一层只做一件事 —— 决定"这件事值不值得让人看见、以什么口吻"。
 *
 * 三条取舍：
 *   1. 只有**人需要行动**的事件才用 question（会被人审门当成待办），其余用 note/task；
 *   2. 派活/验收走 task，因为它们是可勾选的进度，不是闲聊；
 *   3. 能力缺口、评审升级、等人批复 = question —— 这三件事不处理就会卡住。
 */
import type { BoardKind } from "../contract/domains/board.ts";
import type { LoopEvent } from "./loop-driver.ts";

export interface LoopBoardLine {
  kind: BoardKind;
  text: string;
  refs?: string[];
}

/** 黑板单行有个上限（BOARD_MAX_TEXT_CHARS），这里是给长理由留的余量。 */
const MAX_TEXT = 800;

function clip(text: string): string {
  const trimmed = text.trim();
  return trimmed.length <= MAX_TEXT ? trimmed : trimmed.slice(0, MAX_TEXT) + "…";
}

export function loopEventToBoard(event: LoopEvent): LoopBoardLine | null {
  switch (event.type) {
    case "dispatch":
      return {
        kind: "task",
        text: clip(`派活 ${event.taskId}（第 ${event.attempt} 次${event.retryMode === "fresh-session" ? "，换脑" : ""}）`),
        refs: [event.taskId],
      };
    case "verify":
      return event.ok
        ? { kind: "task", text: clip(`${event.taskId} 通过验收（${event.commands} 条命令）`), refs: [event.taskId] }
        : { kind: "task", text: clip(`${event.taskId} 验收没过：${event.fingerprint}`), refs: [event.taskId] };
    case "dispatch-failed":
      return { kind: "note", text: clip(`${event.taskId} 派活失败${event.crashed ? "（宿主崩溃，不扣次数）" : ""}：${event.reason}`), refs: [event.taskId] };
    case "artifact-missing":
      return { kind: "artifact", text: clip(`${event.taskId} 产物不齐：${event.problems.join("；")}`), refs: [event.taskId] };
    case "review":
      return event.action === "revise"
        ? { kind: "note", text: clip(`${event.taskId} 评审打回：${event.detail}`), refs: [event.taskId] }
        : event.action === "escalate"
          ? { kind: "question", text: clip(`${event.taskId} 评审升级给人：${event.detail}`), refs: [event.taskId] }
          : { kind: "note", text: clip(`${event.taskId} 评审通过`) };
    case "capability-gap":
      return event.autoRepair
        ? { kind: "note", text: clip(`${event.taskId} 自动补能力：${event.gaps.map((gap) => (gap.kind === "contract" ? gap.code : gap.name)).join(", ")}`) }
        : { kind: "question", text: clip(`${event.taskId} 缺能力，要人补：${event.gaps.map((gap) => (gap.kind === "contract" ? gap.code : gap.name)).join(", ")}`), refs: [event.taskId] };
    case "awaiting-approval":
      return { kind: "question", text: clip(`${event.taskId} 等你批：${event.reason}（产物：${event.artifact || "无"}）`), refs: [event.taskId] };
    case "goto":
      return { kind: "note", text: clip(`${event.taskId} 不过 → 回到 ${event.target} 重做（第 ${event.depth} 次回退）：${event.reason}`), refs: [event.taskId, event.target] };
    case "split":
      return { kind: "task", text: clip(`${event.taskId} 拆成：${event.children.join(", ")}`), refs: [event.taskId, ...event.children] };
    case "recovered":
      return { kind: "note", text: clip(`${event.taskId} 上次没跑完，已按崩溃恢复（第 ${event.crashes} 次）`) };
    case "stop":
      return { kind: "note", text: clip(`loop 结束：${event.decision}｜${event.detail}`) };
    default:
      return null;
  }
}
