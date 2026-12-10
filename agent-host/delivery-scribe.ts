/**
 * 交付落板：一轮收尾时，把「这一轮真的提交了什么」自动写进协作黑板。
 *
 * 为什么要有它：gate 的 deliver 条件只数黑板上的 artifact / 带 commit·verify 锚点的记录。
 * 模型把活干完并 submit 了，却忘了写 artifact —— gate 就红着，人只能自己去点「放行」。
 * 让谁"记得写"都是记忆型规则（换会话、换模型就失效），所以这条挪到结构上：
 * 收尾时由 Host 用 git 这个不可否认的事实补一条交付记录，与谁记不记得无关。
 *
 * 与 board-mirror 的分工：那个镜像"说了什么"（answer），这个只记"交了哪些提交"
 * （artifact + commit 锚点）。两条都由 Host 写，都不花 token、不多一次模型往返。
 */
import { existsSync } from "node:fs";

import { getAgentDir } from "./sdk-adapter.ts";
import { collabBoardPath, getCollabBoard } from "./collab-board.ts";
import { resolveBoardScope } from "./board-scope.ts";
import { gitCommitsSince } from "./git-delivery.ts";
import { planScribe } from "../lib/collab/delivery-scribe.ts";

export interface ScribeTurnDeliveryInput {
  sessionId: string;
  /** 这一轮开始的毫秒时间戳：没有 trailer 的旧提交靠它划窗。 */
  turnStartedAt: number;
  /** 测试注入用；缺省取 getAgentDir()。 */
  agentDir?: string;
  /** 测试注入用；缺省 process.cwd()。 */
  cwd?: string;
  now?: number;
}

export type ScribeOutcome = "posted" | "skipped-no-board" | "skipped-nothing" | "skipped-error";

/**
 * 补一条交付 artifact。返回结论字符串，便于单测与调试（调用方通常忽略）。
 *
 * 所有失败都吞掉：这是补漏，它自己炸了不许影响收尾 —— 与 board-mirror 同一条纪律。
 */
export async function scribeTurnDelivery(input: ScribeTurnDeliveryInput): Promise<ScribeOutcome> {
  if (process.env.PIFORGE_BOARD_SCRIBE === "0") return "skipped-nothing";
  try {
    const agentDir = input.agentDir ?? getAgentDir();
    const scope = resolveBoardScope(input.sessionId);
    const boardFile = collabBoardPath(agentDir, scope.board);
    /* 没用过黑板的会话不创建板文件：打开任何普通会话不该多出一个文件。 */
    if (!existsSync(boardFile)) return "skipped-no-board";

    const now = input.now ?? Date.now();
    /* 回看窗口比一轮稍宽：长任务里提交时刻可能早于本轮开始（先提交后收尾）。 */
    const since = Math.min(input.turnStartedAt, now) - 30 * 60_000;
    const commits = await gitCommitsSince(input.cwd ?? process.cwd(), since);
    if (commits.length === 0) return "skipped-nothing";

    const board = getCollabBoard(agentDir, scope.board);
    const entries = board.read({ limit: 120 }).entries;
    const plan = planScribe({ sessionId: input.sessionId, commits, entries, since, now });
    if (!plan) return "skipped-nothing";

    const short = plan.pending.map((sha) => sha.slice(0, 7));
    board.post({
      author: { id: "host:delivery-scribe", name: "Host", role: "parent" },
      kind: "artifact",
      text:
        "本轮提交 " + plan.pending.length + " 笔：" + short.join("、") + "。",
      summary: "交付：" + plan.pending.length + " 笔提交 " + short.join("、"),
      refs: [plan.ref, ...plan.pending.map((sha) => "commit:" + sha)],
    });
    return "posted";
  } catch (error) {
    if (process.env.PIFORGE_DEBUG_BOARD === "1") {
      console.error("[delivery-scribe]", error instanceof Error ? error.message : error);
    }
    return "skipped-error";
  }
}
