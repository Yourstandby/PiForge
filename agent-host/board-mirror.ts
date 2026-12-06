/**
 * 主 Agent 回答的兜底镜像：一轮结束，把这一轮的最终回答写进协作黑板。
 *
 * 为什么是 Host 写、而不是让模型调 `board` 工具自己写：
 *   - 覆盖全：#chat / follow_up 队列 / 子 Agent 都走同一个出口，不再取决于
 *     模型这一轮想不想得起来调工具（提示词方案命中率是概率的）；
 *   - 省 token：同一段话模型自己写板要付三次 —— 工具参数里一次、工具结果回显
 *     一次、下一轮再带一次；镜像是本地追加一行，0 token，也不多一次往返；
 *   - 不打断流式：让人看见回答的同时板子上就有结论。
 *
 * `board` 工具仍然保留给「主动记账」的场合（claim / question / artifact），
 * 那些是模型的表达意图，不能由 Host 代替。
 *
 * 防重复：这一轮里模型已经自己写过 answer（at >= 本轮开始时间）就不再镜像。
 * 防新增文件：会话从没用过黑板（文件不存在）就不创建 —— 打开任何普通会话不该
 * 多出黑板文件。
 */
import { existsSync } from "node:fs";
import { getAgentDir } from "./sdk-adapter.ts";
import { collabBoardPath, getCollabBoard, BoardError } from "./collab-board.ts";
import { summarize } from "../lib/collab/summary.ts";
import { resolveBoardScope } from "./board-scope.ts";
import { BOARD_MAX_TEXT_CHARS } from "../contract/domains/board.ts";

export interface MirrorTurnAnswerInput {
  sessionId: string;
  /** 本轮开始的毫秒时间戳：用来判断"这一轮已经自己写过 answer"。 */
  turnStartedAt: number;
  /** 这一轮的最终回答（通常是最后一条 assistant 文本）。 */
  assistantText: string;
  /** 测试注入用；缺省取 getAgentDir()。 */
  agentDir?: string;
}

export type MirrorOutcome = "posted" | "skipped-empty" | "skipped-no-board" | "skipped-already-answered";

/**
 * 同步实现：agent_end 是热路径，且黑板追加本来就是同步写一行。
 * 任何异常都只降级成 `skipped-*`，绝不影响这一轮的正常收尾。
 */
export function mirrorTurnAnswer(input: MirrorTurnAnswerInput): MirrorOutcome {
  if (process.env.PIFORGE_BOARD_MIRROR === "0") return "skipped-empty";
  const text = (input.assistantText ?? "").trim();
  if (!text) return "skipped-empty";
  if (text.length > 4000) return "skipped-empty";

  try {
    const agentDir = input.agentDir ?? getAgentDir();
    const scope = resolveBoardScope(input.sessionId);
    const boardFile = collabBoardPath(agentDir, scope.board);
    if (!existsSync(boardFile)) return "skipped-no-board";

    const board = getCollabBoard(agentDir, scope.board);
    const tail = board.read({ limit: 5 }).entries;
    /* 这一轮已经写过 answer（模型自己调的 board 工具）→ 不重复。 */
    const answeredThisTurn = tail.some(
      (entry) => entry.kind === "answer" && entry.at >= input.turnStartedAt,
    );
    if (answeredThisTurn) return "skipped-already-answered";

    const lastSeq = tail.length > 0 ? tail[tail.length - 1]!.seq : 0;
    const capped = text.length > BOARD_MAX_TEXT_CHARS ? text.slice(0, BOARD_MAX_TEXT_CHARS) : text;
    board.post({
      author: {
        id: "agent:" + input.sessionId,
        name: scope.role === "parent" ? "主 Agent" : scope.name,
        role: scope.role,
      },
      kind: "answer",
      /* 流里读的是这一行：模型自己写汇报时 summary 优先；镜像这条路径是兜底，
         只能本地截一句（提炼不了，至少别把整轮回答铺进看板）。 */
      text: capped,
      summary: summarize(capped),
      detail: capped,
      ...(lastSeq > 0 ? { refs: ["#" + lastSeq] } : {}),
    });
    return "posted";
  } catch (error) {
    if (process.env.PIFORGE_DEBUG_BOARD === "1") {
      console.error("[board-mirror]", error instanceof BoardError ? error.message : error);
    }
    return "skipped-empty";
  }
}
