/**
 * 派发后的进度阶段：人点完发布之后，面板必须回答「它到底开始了没有」。
 *
 * 为什么单独成文件：这是纯派生，输入全在现有 view 里（tasks / agents / stream），
 * 不新增任何开关或 Host 字段 —— 多一个本地开关就多一处会和真相打架的地方。
 * 放在组件里写过两版，都因为「哪些信号算动了」散在渲染分支里而漂移。
 *
 * 阶段是**单向推进**的：已经到过的阶段不会因为某个信号暂时消失而回退
 * （主 Agent 拆完 3 条又开始跑工具，不该从「已拆解」退回「拆解中」）。
 */

export type ProgressPhase =
  /** 还没发出去（input 里在打字）。 */
  | "idle"
  /** 已写板，正在唤醒 / 冷启动 Host。 */
  | "waking"
  /** 主 Agent 起来了，正在读黑板、拆解。 */
  | "reading"
  /** 拆出了至少一条任务。 */
  | "decomposed"
  /** 有席位接了活，或主 Agent 自己在跑工具。 */
  | "working"
  /** 这一轮收工（主 Agent 不再在跑）。 */
  | "settled";

export interface ProgressInput {
  /** 派发状态：只有 sending/sent 才算「发出去过」。 */
  dispatch: "idle" | "sending" | "sent" | "error";
  /** 派发成功的那一刻（黑板 seq 或时间戳，仅用于算等待时长）。 */
  anchor: number | null;
  /** 主 Agent 是否在跑（Host 推送的唯一真相）。 */
  agentRunning: boolean;
  /** 这一轮是否**曾经**起来过：区分「还没醒」与「已经收工」。 */
  everRan: boolean;
  /** 交付清单条数（= 拆解出几条）。 */
  taskCount: number;
  /** 交付清单里已勾选的条数。 */
  taskDone: number;
  /** 有没有席位在 working/thinking（不含占位席位）。 */
  activeSeats: number;
  /** 已经认领了具体活（task 非空）的席位数。 */
  claimedSeats: number;
  /** 派发之后有没有出现过任何可见动作（板记录 / 工具 / 思考）。 */
  moved: boolean;
  /** 距派发多久（毫秒）。 */
  waitedMs: number;
}

export interface Progress {
  phase: ProgressPhase;
  /** 拆解出的条数：0 表示还没拆。 */
  taskCount: number;
  taskDone: number;
  activeSeats: number;
  claimedSeats: number;
  waitedMs: number;
  /**
   * 慢，但不是错：唤醒阶段超过冷启动预算，或读取阶段长时间没有新动作。
   * 与 ActivityBar 的 STALL_MS（90s）同源，75s 卡住看门狗只管「板上无新记录」。
   */
  stale: boolean;
}

/** 冷启动预算：Host 首次拉起 1–2 分钟是常见值，超过它才值得提示。 */
export const WAKE_BUDGET_MS = 120_000;
/** 读取阶段多久没有可见动作算「慢」：与 ActivityBar 的停滞阈值一致。 */
export const READ_BUDGET_MS = 90_000;

const ORDER: readonly ProgressPhase[] = [
  "idle",
  "waking",
  "reading",
  "decomposed",
  "working",
  "settled",
];

function rank(phase: ProgressPhase): number {
  return ORDER.indexOf(phase);
}

/**
 * 从原始信号算出当前阶段。
 *
 * previous 是上一帧的阶段：传入它才能保证单向推进。不传就按当前信号现算。
 */
export function deriveProgress(input: ProgressInput, previous?: ProgressPhase): Progress {
  const waitedMs = Math.max(0, input.waitedMs);
  const base = {
    taskCount: Math.max(0, input.taskCount),
    taskDone: Math.min(Math.max(0, input.taskDone), Math.max(0, input.taskCount)),
    activeSeats: Math.max(0, input.activeSeats),
    claimedSeats: Math.max(0, input.claimedSeats),
    waitedMs,
  };

  let phase: ProgressPhase;
  if (input.dispatch === "idle") {
    phase = "idle";
  } else if (input.dispatch === "error") {
    /* 失败不推进：停在发出去过的那一档，让提示条去讲原因，而不是假装还在跑。 */
    phase = "waking";
  } else if (!input.everRan && !input.moved && input.taskCount === 0) {
    phase = "waking";
  } else if (input.taskCount > 0 && (input.claimedSeats > 0 || input.activeSeats > 0)) {
    phase = "working";
  } else if (input.taskCount > 0) {
    phase = "decomposed";
  } else if (input.moved || input.agentRunning) {
    phase = "reading";
  } else {
    phase = "waking";
  }

  /**
   * 收工在两种情况下成立，且都要求「现在不在跑」：
   *
   *  1. 起来过（everRan）：正常收工；
   *  2. 从没看到它跑起来、但停在 reading：短轮次 / 面板后挂时一次都没撞上
   *     agentRunning=true，everRan 永远是 false —— 阶段条就永远停在「读板拆解」，
   *     产出都已经在磁盘上了还在念进度。
   *
   * 判据取 phase 而不是 moved：moved 与 taskCount 是两回事，靠 moved 收口会把
   * 「刚拆完、等席位接」的 decomposed 也当成收工，进度条在派活的瞬间就消失。
   *
   * 还没醒来（waking 且零动作）绝不能判成收工：那才是真的还没开始。
   */
  if (!input.agentRunning && phase !== "waking" && (input.everRan || phase === "reading")) {
    phase = "settled";
  }

  if (previous && rank(previous) > rank(phase)) phase = previous;

  const stale =
    phase === "waking"
      ? waitedMs >= WAKE_BUDGET_MS
      : phase === "reading"
        ? waitedMs >= READ_BUDGET_MS && !input.moved
        : false;

  return { phase, ...base, stale };
}

/** 一句话说明当前阶段（i18n key 已在 dictionaries 里给出中英两版）。 */
export function progressKey(phase: ProgressPhase): string | null {
  switch (phase) {
    case "waking":
      return "collab.progress.waking";
    case "reading":
      return "collab.progress.reading";
    case "decomposed":
      return "collab.progress.decomposed";
    case "working":
      return "collab.progress.working";
    case "settled":
      return "collab.progress.settled";
    default:
      return null;
  }
}
