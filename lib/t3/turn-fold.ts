import type { T3TimelineRow } from "./adapter.ts";
import { formatDuration } from "./format-duration.ts";

/**
 * T3 的「回合折叠」（`turn-fold`）。
 *
 * 读完 `MessagesTimeline.logic.ts` 的 `buildTurnFolds` + `deriveMessagesTimelineRows` 之后
 * 落到 PiForge 行模型上的等价物。要点（顺序就是 T3 的判断顺序）：
 *
 * 1. **一个回合一条折叠**，不是每个工具分组一条。锚点是回合的第一条内容。
 * 2. **正在跑的回合不折叠**（T3: `turnGroupIsStreaming` 直接 continue）——所以流式时
 *    用户看到的是逐条展开的过程，落定之后才收成一行。
 * 3. 折叠起来时**隐藏的是整回合的过程**：中间叙述、思考、工具全都进去，
 *    **只留最后一条助手正文**（T3 的 `terminalEntry`）和折叠标题本身。
 * 4. 没东西可折（比如只剩一条工具）就不生成折叠行。
 * 5. 标题：`Worked for 2m 56s`，算不出时长时是 `Worked`。
 *    （T3 还有 `You stopped after …`，那要看 run 的中断状态，PiForge 的 turn 视图拿不到。）
 */
export interface T3TurnFoldRow {
  readonly kind: "turn-fold";
  readonly id: string;
  readonly createdAt?: number;
  readonly label: string;
  /** 折叠内容：展开时按原顺序渲染。 */
  readonly folded: readonly T3TimelineRow[];
}

/**
 * 正在跑的那一回合的标题（T3 的 `working` 行）。
 * 和落定后的 `turn-fold` 是一对：「Working for 45s」→ 跑完变「Worked for 45s」。
 * 它自己不带可展开内容，就是一条带分隔线的状态行。
 */
export interface T3WorkingRow {
  readonly kind: "working";
  readonly id: string;
  /** 回合开始时间（ms）：计时从它算。缺了就显示「Working…」。 */
  readonly createdAt?: number;
}

export type T3FoldableRow = T3TimelineRow | T3TurnFoldRow | T3WorkingRow;

export function isTurnFoldRow(row: T3FoldableRow): row is T3TurnFoldRow {
  return row.kind === "turn-fold";
}

export function isWorkingRow(row: T3FoldableRow): row is T3WorkingRow {
  return row.kind === "working";
}

/** 一条回合是不是还在跑：有 running 的工具就算。 */
function turnIsStreaming(rows: readonly T3TimelineRow[]): boolean {
  return rows.some(
    (row) => row.kind === "work" && row.entries.some((entry) => entry.status === "running"),
  );
}

function turnDurationMs(rows: readonly T3TimelineRow[]): number {
  let total = 0;
  for (const row of rows) {
    if (row.kind !== "work") continue;
    for (const entry of row.entries) total += entry.durationMs ?? 0;
  }
  return total;
}

/**
 * 把落定的回合收成 `turn-fold` 行。
 *
 * `agentRunning` 由调用方给（整体还在流式时，最后一回合不折）——
 * 纯函数不碰时钟，否则测试就得造时间。
 */
export function foldSettledTurns(
  rows: readonly T3TimelineRow[],
  options: { agentRunning?: boolean } = {},
): T3FoldableRow[] {
  const result: T3FoldableRow[] = [];
  let index = 0;

  while (index < rows.length) {
    const row = rows[index]!;
    // 用户消息之前不会出现回合折叠；直接透传。
    if (row.kind === "user") {
      result.push(row);
      index += 1;
      continue;
    }

    // 收集这一回合的连续行（直到下一条用户消息）。
    const turn: T3TimelineRow[] = [];
    while (index < rows.length && rows[index]!.kind !== "user") {
      turn.push(rows[index]!);
      index += 1;
    }
    const isLastTurn = index >= rows.length;

    /**
     * 只有**最后一个**回合可能是"正在跑"。前面的回合一律算落定：
     * 尾部窗口里经常缺工具结果（历史被截断），那种 entry 看起来永远 running，
     * 按它判断会让整段历史都不折叠。
     */
    const stillRunning = isLastTurn && (turnIsStreaming(turn) || Boolean(options.agentRunning));
    if (stillRunning) {
      // 跑动中给一条「Working for 45s」状态行（T3 的 working 行）：
      // 没有它，用户只能盯着最后一行工具发呆，不知道整体跑了多久。
      const anchor = turn[0];
      if (anchor && turn.some((candidate) => candidate.kind === "work")) {
        result.push({
          kind: "working",
          id: `working:${anchor.id}`,
          ...("createdAt" in anchor && anchor.createdAt !== undefined
            ? { createdAt: anchor.createdAt }
            : {}),
        });
      }
      result.push(...turn);
      continue;
    }

    // 只留最后一条有正文的助手消息；其余（含中间叙述、思考、工具）都进折叠。
    const terminalIndex = (() => {
      for (let i = turn.length - 1; i >= 0; i -= 1) {
        const candidate = turn[i]!;
        if (candidate.kind === "assistant" && candidate.text.trim().length > 0) return i;
      }
      return -1;
    })();
    const folded = turn.filter((_row, i) => i !== terminalIndex);
    const hiddenWork = folded.some((candidate) => candidate.kind === "work");

    // 没折叠到任何「过程」就不做折叠行：只有一条结果时多一层点击是负担。
    if (!hiddenWork || folded.length === 0) {
      result.push(...turn);
      continue;
    }

    const durationMs = turnDurationMs(folded);
    const anchor = turn[0]!;
    result.push({
      kind: "turn-fold",
      id: `turn-fold:${anchor.id}`,
      ...("createdAt" in anchor && anchor.createdAt !== undefined
        ? { createdAt: anchor.createdAt }
        : {}),
      label: durationMs > 0 ? `Worked for ${formatDuration(durationMs)}` : "Worked",
      folded,
    });
    if (terminalIndex !== -1) result.push(turn[terminalIndex]!);
  }

  return result;
}
