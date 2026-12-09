/**
 * 空转检测：主 Agent「说了要去做、然后没动手」。
 *
 * 这不是模型说谎，是 agent loop 的正常语义 —— 一轮助手消息里没有任何工具调用，
 * 那一轮就结束了。于是「我马上补提交，然后做前端那一半」这种句子会照原样留在
 * 时间线上，而它一次工具都没调。人看到的是：话说了，活没干，面板还显示 Working。
 *
 * 这里只做一件事：把这个状态**判出来**，交给 panel 显示 + 现有的「解除阻塞」催办。
 * 不做自动续跑 —— 自动催办一旦被模型无视就会变成死循环，那比空转更难查。
 *
 * 判据刻意保守（三条必须同时成立），宁可漏报也不误报：
 *   1. 主 Agent 当前没在跑（parentWorking=false）；
 *   2. 还有未完成的交付清单项；
 *   3. 最后一轮思考之后，没有发生过任何一次工具调用，也没有工具在跑。
 */
export type StallReason = "stalled" | "working" | "no-open-task" | "no-thought" | "acted-after-thought" | "tool-running";

export interface StallToolCall {
  status: string;
  startedAt: number;
}

export interface StallThought {
  at: number;
  turn: number;
}

export interface StallInput {
  /** Host 推送的主 Agent 是否在跑（agent_end 之后必须是 false）。 */
  parentWorking: boolean;
  /** 交付清单里还没收口的条数。 */
  openTasks: number;
  toolCalls: readonly StallToolCall[];
  thoughts: readonly StallThought[];
}

export interface StallSignal {
  stalled: boolean;
  reason: StallReason;
  /** 卡在第几轮；没有思考记录时为 null。 */
  turn: number | null;
}

const NOT_STALLED = (reason: StallReason, turn: number | null = null): StallSignal => ({
  stalled: false,
  reason,
  turn,
});

export function detectStall(input: StallInput): StallSignal {
  if (input.parentWorking) return NOT_STALLED("working");
  if (input.openTasks <= 0) return NOT_STALLED("no-open-task");
  /* 有工具还挂着 running：它不是空转，是没收到回包（另一类问题，别混进来）。 */
  if (input.toolCalls.some((call) => call.status === "running")) return NOT_STALLED("tool-running");

  const last = input.thoughts[input.thoughts.length - 1];
  if (!last) return NOT_STALLED("no-thought");

  /* 最后一轮思考之后动过手 → 只是还没轮到他说话，不算空转。 */
  if (input.toolCalls.some((call) => call.startedAt >= last.at)) {
    return NOT_STALLED("acted-after-thought", last.turn);
  }
  return { stalled: true, reason: "stalled", turn: last.turn };
}
