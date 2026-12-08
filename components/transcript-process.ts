/**
 * 过程分组：把一轮对话里的「思考」与「工具调用」按真实时间顺序折叠成
 * `思考 → 其后的 0..N 个工具` 的组，供 Transcript 渲染「每段思考下方紧跟它
 * 触发的工具调用」。
 *
 * 单独成模块（无 JSX、无 React）是为了能直接跑 `node --test`。
 */

import type { AssistantMessage, ToolResultMessage } from "@/lib/types";

export type RoundProcessThinking = {
  text: string;
  /** 所属 assistant 消息的 usage（用于估算这段思考的 token / 花费）。 */
  usage?: AssistantMessage["usage"];
  /** 树节点 id：支持「从这里分支 / 分叉」。 */
  entryId?: string;
  timestamp?: number;
};

export type RoundProcessTool = {
  block: {
    kind: "tool";
    name: string;
    input: Record<string, unknown>;
    /** 调用 id：看门狗按它把「卡住」只标到对应的那一行。 */
    toolCallId?: string;
    result?: ToolResultMessage;
  };
  usage?: AssistantMessage["usage"];
};

/** 线性扫描的输入项：思考或工具，顺序即真实发生顺序。 */
export type ProcessBlock =
  | { kind: "thinking"; thinking: RoundProcessThinking }
  | { kind: "tool"; tool: RoundProcessTool };

export interface RoundProcessGroup {
  /** 缺省表示「只有工具、没有前置思考」。 */
  thinking?: RoundProcessThinking;
  tools: RoundProcessTool[];
}

export interface RoundProcess {
  groups: RoundProcessGroup[];
}

/**
 * 最后一个块是不是文字。
 * 一条 assistant 消息边流边长出块：思考 →（工具）→ 文字。最后一块是文字时，
 * 上面的思考/工具一定已经跑完 —— 这是「过程态」最可靠的收尾信号。
 */
export function lastBlockIsText(blocks: readonly { kind: string }[]): boolean {
  return blocks.length > 0 && blocks[blocks.length - 1].kind === "text";
}

/**
 * 挑出「最终回复」所在的文字块下标，-1 表示本条消息里没有最终回复（全是推导过程）。
 *
 * 判定必须看**整轮**，不能只看本条消息：
 * 1. 过程常常在**上一条** assistant 消息里（pi 把工具调用单独存一条），只看本条就会
 *    认为「前面没有过程」，把最后一整段总结判成中间叙述，折进「推导过程」里藏起来 ——
 *    用户看到的就是「总结不见了」。所以调用方用 `isRoundFinalText` 说明本条是不是
 *    整轮最后一段文字，用 `hasProcess` 说明整轮有没有过程。
 * 2. 反过来，本条不是整轮最后一段文字，就一定是推导过程，不做候选。
 * 3. 还在流式输出、且这段文字后面又跟上工具 → 它只是中途交代，不是结论。
 */
export function pickFinalTextIndex(
  blocks: readonly { kind: string }[],
  options: { isRoundFinalText: boolean; hasProcess: boolean; live?: boolean },
): number {
  if (!options.isRoundFinalText) return -1;
  let index = -1;
  for (let cursor = blocks.length - 1; cursor >= 0; cursor -= 1) {
    if (blocks[cursor].kind === "text") {
      index = cursor;
      break;
    }
  }
  if (index < 0) return -1;
  const isProcess = (block: { kind: string }) => block.kind === "tool" || block.kind === "thinking";
  const hasProcessBefore = options.hasProcess || blocks.slice(0, index).some(isProcess);
  if (!hasProcessBefore) return -1;
  const processResumed = Boolean(options.live) && blocks.slice(index + 1).some(isProcess);
  return processResumed ? -1 : index;
}

/** 某段思考在界面上还算不算「思考中…」。 */
export type ThinkingLiveness = {
  /** 这一轮正在跑（最后一条消息 + 会话 busy）。 */
  live: boolean;
  /** 已经开始输出最终回复。 */
  finalStarted: boolean;
  /** 这条消息的最后一个块是文字（正文已经接管）。 */
  trailingText: boolean;
  /** 本组之后还有别的过程组。 */
  hasLaterGroup: boolean;
  /** 本组思考后面已经挂着工具调用。 */
  hasTools: boolean;
};

/**
 * 思考是否仍在流式输出。
 *
 * 只看 live / finalStarted 是不够的：pi 把「思考 + 工具调用」存成一条消息，
 * message_end 之后工具还在跑，live 依旧是 true，于是思考标题会一直转圈
 * 停在「思考中…」—— 思考其实早就结束了。所以还要看本组之后有没有工具、
 * 有没有下一组、正文有没有接管。
 */
export function isThinkingLive(state: ThinkingLiveness): boolean {
  if (!state.live || state.finalStarted) return false;
  if (state.trailingText || state.hasLaterGroup) return false;
  return !state.hasTools;
}

/** 还没有结果的工具数（= 真正在执行的调用数）。 */
export function pendingToolCount(items: readonly { block: { result?: unknown } }[]): number {
  let count = 0;
  for (const item of items) if (!item.block.result) count += 1;
  return count;
}

/**
 * 「工具」一栏是否在执行中。
 *
 * 只看会话 busy 不够：pi 的工具结果随消息落库，结果一到就该停转 ——
 * 哪怕模型还在往下写（live 仍为 true），否则标题会一直「正在执行」+ 转圈。
 */
export function isToolsExecuting(running: boolean, pending: number): boolean {
  return running && pending > 0;
}

/** 遇到思考就开新组，遇到工具就挂到当前组（保持时间顺序）。 */
export function groupProcessBlocks(blocks: readonly ProcessBlock[]): RoundProcessGroup[] {
  const groups: RoundProcessGroup[] = [];
  for (const block of blocks) {
    if (block.kind === "thinking") {
      groups.push({ thinking: block.thinking, tools: [] });
      continue;
    }
    // 没有前置思考（模型直接开调），或同一段思考后的连续/并行调用：
    // 挂到当前组；完全没有组时自己开一个，保证「只有工具」的老会话照常显示。
    const current = groups[groups.length - 1];
    if (current) current.tools.push(block.tool);
    else groups.push({ tools: [block.tool] });
  }
  return groups;
}
