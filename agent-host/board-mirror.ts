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
 * 防重复：两条判据任一命中就不镜像 ——
 *   1) 这一轮里模型已经自己写过 answer（at >= 本轮开始时间）；
 *   2) 板子上最近几条 answer 里已有同一段话。子 Agent 手工回帖的时刻常常早于
 *      turnStartedAt（它先想先写、Host 后收尾），只比时间戳会把同一段回答写两遍。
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

/** 正文比对的回看窗口：15 分钟外说过同一句话，不该再当作重复吞掉。 */
const DEDUPE_WINDOW_MS = 15 * 60_000;

/** 去空白与常见 markdown 记号后取前 60 字：同一段话换个换行、缩进也算同一条。 */
function answerHead(value: string): string {
  /* 标点也算噪声：同一段话重排时全角半角、句号有无都会变，但那还是同一句话。 */
  return value.replace(/[\s#*`>，。：；、！？,.:;!?"'()（）【】\[\]]/g, "").slice(0, 60);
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
    const lastSeq = tail.length > 0 ? tail[tail.length - 1]!.seq : 0;
    const capped = text.length > BOARD_MAX_TEXT_CHARS ? text.slice(0, BOARD_MAX_TEXT_CHARS) : text;
    /*
     * 判「这一轮已经有人写过 answer」：时间戳只是其中一条依据。
     * 子 Agent 常在 Host 收尾之前就自己回帖，那一刻早于 turnStartedAt，
     * 光看时间会把同一段回答写两遍 —— 所以正文相同（同一窗口内）也算。
     */
    const head = answerHead(capped);
    const answeredThisTurn = tail.some(
      (entry) =>
        entry.kind === "answer" &&
        (entry.at >= input.turnStartedAt ||
          (entry.at >= input.turnStartedAt - DEDUPE_WINDOW_MS && answerHead(entry.text ?? "") === head)),
    );
    if (answeredThisTurn) return "skipped-already-answered";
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
