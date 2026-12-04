/**
 * 换基座的「断点转交」：把一场会话归一化成**与基座无关**的转录，再渲染成目标基座
 * 认得的一次性开场文件。
 *
 * 为什么不是双向格式转换器：
 *   - v3（pi）与 v4（rpi）互有对方没有的东西（v4 的 record/lane/fact，v3 的
 *     toolResult/compaction），双向转换必然有损，而且成本是 N²：每加一个基座就要一对
 *     转换器，转换 bug 还会静默毁用户数据。
 *   - 这里只做**单向、一次性**：canonical 转录 → 目标基座的开场文件。旧会话文件只读，
 *     谁的文件谁负责。
 *
 * 语义边界（重要）：
 *   能保证：消息不丢、语义等价、能切回来；
 *   不能保证：同一会话 id、分支树存活、KV 前缀缓存（换实现必然重算）。
 */
import { randomUUID } from "node:crypto";

export interface HandoffTurn {
  role: "user" | "assistant";
  text: string;
  /** 只留工具名（+ 结果要点），不重放原始输出：否则一次转交吃掉半个上下文窗口。 */
  tools?: string[];
}

export interface HandoffTranscript {
  turns: HandoffTurn[];
  /** 被裁剪掉的段数（一段 = 一问一答）。 */
  droppedTurns: number;
  chars: number;
}

export interface HandoffOptions {
  /** 保留最近多少段。默认 20。 */
  limitTurns?: number;
  /** 单条正文上限，超出截断。默认 4000 字符。 */
  maxTurnChars?: number;
  /** 每条工具摘要上限。默认 120 字符。 */
  toolSummaryChars?: number;
}

export const HANDOFF_DEFAULT_TURNS = 20;
const DEFAULT_MAX_TURN_CHARS = 4000;
const DEFAULT_TOOL_SUMMARY_CHARS = 120;

function clampText(text: string, max: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  return trimmed.slice(0, max) + " …(已截断)";
}

/**
 * 从一段轮次里裁出可转交的部分。
 *
 * 起点永远落在 user 上：从中间截会让新基座收到一条没有提问的回答，模型接不上话。
 */
export function buildHandoffTranscript(
  turns: readonly HandoffTurn[],
  options: HandoffOptions = {},
): HandoffTranscript {
  const limitTurns = Math.max(1, Math.trunc(options.limitTurns ?? HANDOFF_DEFAULT_TURNS));
  const maxTurnChars = Math.max(200, Math.trunc(options.maxTurnChars ?? DEFAULT_MAX_TURN_CHARS));
  const toolChars = Math.max(20, Math.trunc(options.toolSummaryChars ?? DEFAULT_TOOL_SUMMARY_CHARS));

  const usable = turns.filter((turn) => turn.text.trim().length > 0 || (turn.tools?.length ?? 0) > 0);
  const starts: number[] = [];
  usable.forEach((turn, index) => {
    if (turn.role === "user") starts.push(index);
  });
  if (starts.length === 0) {
    const kept = usable.map((turn) => normalizeTurn(turn, maxTurnChars, toolChars));
    return { turns: kept, droppedTurns: 0, chars: countChars(kept) };
  }
  const keepFromSegment = Math.max(0, starts.length - limitTurns);
  const keepFromIndex = starts[keepFromSegment]!;
  const kept = usable
    .slice(keepFromIndex)
    .map((turn) => normalizeTurn(turn, maxTurnChars, toolChars));
  return { turns: kept, droppedTurns: keepFromSegment, chars: countChars(kept) };
}

function normalizeTurn(turn: HandoffTurn, maxTurnChars: number, toolChars: number): HandoffTurn {
  const tools = turn.tools?.map((tool) => clampText(tool, toolChars)).filter((tool) => tool.length > 0);
  return {
    role: turn.role,
    text: clampText(turn.text, maxTurnChars),
    ...(tools && tools.length > 0 ? { tools } : {}),
  };
}

function countChars(turns: readonly HandoffTurn[]): number {
  return turns.reduce((sum, turn) => sum + turn.text.length + (turn.tools?.join(" ").length ?? 0), 0);
}

/** `<ts>_<id>.jsonl`：与 pi 自己的命名一致，`sessionIdFromPath` 才认得出来。 */
export function handoffFileName(id: string, timestamp: Date): string {
  const iso = timestamp.toISOString().replace(/[:.]/g, "-");
  return iso + "_" + id + ".jsonl";
}

export function newHandoffSessionId(target: "pi" | "rpi"): string {
  // rpi 会话 id 走 --session-id，用 rpi- 前缀让后续任何地方都能一眼认出底座。
  return target === "rpi" ? "rpi-" + randomUUID() : randomUUID();
}

export interface RenderHandoffInput {
  sessionId: string;
  cwd: string;
  transcript: HandoffTranscript;
  timestamp?: Date;
}

/**
 * 渲染成 pi v3 的会话文件（{"type":"session","version":3,…} + message 条目）。
 *
 * 两个方向都用它：pi 直接打开这种文件；rpi 用 --session <path> 导入 v3（上游有 v3
 * 兼容层）。于是**只有一个渲染器**：新增基座只要会读 v3 或读 canonical，不需要一对
 * 转换器。
 */
export function renderHandoffSessionJsonl(input: RenderHandoffInput): string {
  const timestamp = input.timestamp ?? new Date();
  const iso = timestamp.toISOString();
  const lines: string[] = [
    JSON.stringify({
      type: "session",
      version: 3,
      id: input.sessionId,
      timestamp: iso,
      cwd: input.cwd,
      handoff: { at: iso, turns: input.transcript.turns.length },
    }),
  ];
  let parentId: string | null = null;
  input.transcript.turns.forEach((turn, index) => {
    const id = "h" + index;
    const content = turn.tools?.length
      ? turn.text + "\n\n[使用过的工具] " + turn.tools.join(" · ")
      : turn.text;
    lines.push(
      JSON.stringify({
        type: "message",
        id,
        parentId,
        timestamp: iso,
        message: { role: turn.role, content },
      }),
    );
    parentId = id;
  });
  return lines.join("\n") + "\n";
}

export interface HandoffRecord {
  fromSessionId: string | null;
  fromPath: string | null;
  toRuntime: "pi" | "rpi";
  toSessionId: string;
  toPath: string;
  turns: number;
  droppedTurns: number;
  chars: number;
  at: string;
}

export function buildHandoffRecord(input: {
  fromSessionId?: string | null;
  fromPath?: string | null;
  toRuntime: "pi" | "rpi";
  toSessionId: string;
  toPath: string;
  transcript: HandoffTranscript;
  timestamp?: Date;
}): HandoffRecord {
  return {
    fromSessionId: input.fromSessionId ?? null,
    fromPath: input.fromPath ?? null,
    toRuntime: input.toRuntime,
    toSessionId: input.toSessionId,
    toPath: input.toPath,
    turns: input.transcript.turns.length,
    droppedTurns: input.transcript.droppedTurns,
    chars: input.transcript.chars,
    at: (input.timestamp ?? new Date()).toISOString(),
  };
}
