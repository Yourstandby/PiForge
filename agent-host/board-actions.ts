/**
 * 黑板动作的落地实现（与扩展壳分开，便于单测直接打）。
 *
 * 文案风格刻意压缩：黑板内容是**每一轮都要进上下文**的东西，多一行说明就多
 * 一份 token。所以只回「头部游标 + 一行一条记录」，语义靠行内标签表达。
 */
import type { BoardEntry, BoardKind, BoardPage } from "../contract/domains/board.ts";
import { BoardError, type CollabBoard } from "./collab-board.ts";
import type { ResolvedBoardScope } from "./board-scope.ts";

export interface BoardActionInput {
  action: "post" | "read" | "wait";
  text?: string;
  /** 一句话汇报（≤BOARD_MAX_SUMMARY_CHARS）：流里只渲染它。 */
  summary?: string;
  /** 全文：抽屉里展开看。 */
  detail?: string;
  kind?: string;
  refs?: string[];
  /** 派活明细（post 专用）：谁做什么。结构见 contract/domains/board.ts。 */
  assign?: unknown;
  since?: number;
  limit?: number;
  timeoutMs?: number;
  authorId?: string;
}

export interface BoardActionResult {
  text: string;
  details: {
    kind: "board";
    action: BoardActionInput["action"];
    sessionId: string;
    head: number;
    /** post 返回新记录；read/wait 返回这一页。 */
    entries: BoardEntry[];
    /** 作者角色，UI 与权限审计都看它。 */
    role: string;
  };
}

function formatEntry(entry: BoardEntry): string {
  const refs = entry.refs && entry.refs.length > 0 ? ` (${entry.refs.join(", ")})` : "";
  /* 分配要跟着回显：否则下一条读板的 agent 只看得到散文，还得自己总结谁做什么。 */
  const assign = entry.assign && entry.assign.length > 0
    ? " {assign: " + entry.assign.map((item) => item.seat + "=" + item.task).join("; ") + "}"
    : "";
  return `#${entry.seq} ${entry.author.role}/${entry.author.name} [${entry.kind}] ${entry.text}${refs}${assign}`;
}

function formatPage(page: BoardPage): string {
  const header = `board head=${page.head} — ${page.entries.length} 条`;
  if (page.entries.length === 0) return header;
  return [header, ...page.entries.map(formatEntry)].join("\n");
}

export async function runBoardAction(
  board: CollabBoard,
  scope: ResolvedBoardScope,
  authorId: string,
  input: BoardActionInput,
): Promise<BoardActionResult> {
  const author = { id: authorId, name: scope.name, role: scope.role };
  const details = (action: BoardActionInput["action"], head: number, entries: BoardEntry[]) => ({
    kind: "board" as const,
    action,
    sessionId: board.sessionId,
    head,
    entries,
    role: scope.role,
  });

  if (input.action === "post") {
    const entry = board.post({
      author,
      kind: (input.kind ?? "note") as BoardKind,
      text: input.text ?? "",
      ...(input.summary ? { summary: input.summary } : {}),
      ...(input.detail ? { detail: input.detail } : {}),
      ...(input.refs ? { refs: input.refs } : {}),
      ...(input.assign === undefined ? {} : { assign: input.assign }),
    });
    return {
      text: `posted ${formatEntry(entry)}`,
      details: details("post", board.head, [entry]),
    };
  }

  const query = {
    ...(typeof input.since === "number" ? { since: input.since } : {}),
    ...(typeof input.limit === "number" ? { limit: input.limit } : {}),
    ...(input.kind ? { kind: input.kind as BoardKind } : {}),
    ...(input.authorId ? { authorId: input.authorId } : {}),
  };

  if (input.action === "wait") {
    const entries = await board.waitFor(query, input.timeoutMs ?? 30_000);
    const text =
      entries.length === 0
        ? `board head=${board.head} — 超时，没有新记录`
        : formatPage({ sessionId: board.sessionId, head: board.head, entries });
    return { text, details: details("wait", board.head, entries) };
  }

  if (input.action !== "read") {
    throw new BoardError(`unknown board action: ${String(input.action)}`);
  }
  const page = board.read(query);
  return { text: formatPage(page), details: details("read", page.head, page.entries) };
}
