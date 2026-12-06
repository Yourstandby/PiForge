"use client";

/**
 * 黑板 → Agent 的派发：人往黑板写一条之后，把这件事真正交给主 Agent。
 *
 * 之前缺的就是这一根线：board.post 只追加日志，没有任何进程会被唤醒。这里在写板
 * 成功之后补一条 prompt（会话在跑就先 follow_up），提示主 Agent 用 board 工具读板、
 * 拆任务、必要时用 spawn_agent 派生助手。
 *
 * 冷会话（Host 里没有活进程）会先撞信任闸门并返回 409：这条路不在这里硬闯，
 * 直接把人话错误抛回面板，让用户先去「单 Agent」里发一次消息完成信任。
 */
import type { BoardEntry } from "@contract/domains/board";
import { sendAgentCommand } from "../agent-client.ts";

export type DispatchMode = "prompt" | "follow_up";

/** 组装给主 Agent 的派发指令：只带定位信息 + 下一步，不重复黑板原文。 */
export function buildDispatchMessage(entry: BoardEntry): string {
  const refs = entry.refs && entry.refs.length > 0 ? " refs=" + entry.refs.join(",") : "";
  return [
    "【协作黑板】人刚写了一条记录，需要你处理。",
    "#" + entry.seq + " [" + entry.kind + "] " + entry.text + refs,
    "接下来：用 board 工具 read 取上下文；把任务拆成可并行的部分；需要并行就用 spawn_agent 派生助手，并在 board 上给它们留下明确任务；每完成一步往 board post 一条记录。",
  ].join("\n");
}

function friendly(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  if (/409/.test(text)) return "会话未运行（需要信任）：先在「单 Agent」里发一次消息完成信任，再回来派发。";
  return text;
}

/**
 * @returns 用了哪条命令：prompt = 新开一轮；follow_up = 主 Agent 正在跑，排进队列。
 */
export async function dispatchBoardEntry(sessionId: string, entry: BoardEntry): Promise<DispatchMode> {
  const message = buildDispatchMessage(entry);
  const clientMessageId = "board-" + entry.seq + "-" + Date.now();
  try {
    await sendAgentCommand(sessionId, { type: "prompt", message, clientMessageId });
    return "prompt";
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    if (/streaming|busy|in progress|already running|E_BUSY/i.test(text)) {
      await sendAgentCommand(sessionId, { type: "follow_up", message });
      return "follow_up";
    }
    throw new Error(friendly(error));
  }
}
