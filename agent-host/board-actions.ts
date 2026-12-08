/**
 * 黑板动作的落地实现（与扩展壳分开，便于单测直接打）。
 *
 * 文案风格刻意压缩：黑板内容是**每一轮都要进上下文**的东西，多一行说明就多
 * 一份 token。所以只回「头部游标 + 一行一条记录」，语义靠行内标签表达。
 */
import { BOARD_MAX_SUMMARY_CHARS, type BoardEntry, type BoardKind, type BoardPage } from "../contract/domains/board.ts";
import { summarize } from "../lib/collab/summary.ts";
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
  /** 附件（post 专用）：人贴的图/文件，只带落地路径。缺了它就是"模型看不到图"的根因。 */
  attachments?: unknown;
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
  /* 附件路径必须跟着回显：子 Agent 读板时只有正文，没有路径就永远读不到那张图。 */
  const files = entry.attachments && entry.attachments.length > 0
    ? " [附件 " + entry.attachments.map((item) => item.path).join(", ") + "]"
    : "";
  return `#${entry.seq} ${entry.author.role}/${entry.author.name} [${entry.kind}] ${entry.text}${refs}${files}${assign}`;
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
    const text = input.text ?? "";
    /**
     * 写方没给一句话汇报时本地兜底：左栏只渲染 summary，缺了它就是一整段
     * 长回答铺进时间轴（主 Agent 的汇报偏多就是从这里来的）。摘要取首句，
     * 全文仍在 text/detail 里，一个字都没丢。
     */
    const summary =
      input.summary?.trim() ||
      summarize(text, BOARD_MAX_SUMMARY_CHARS - 1);
    const entry = board.post({
      author,
      kind: (input.kind ?? "note") as BoardKind,
      text,
      ...(summary ? { summary } : {}),
      ...(input.detail ? { detail: input.detail } : {}),
      ...(input.refs ? { refs: input.refs } : {}),
      ...(input.assign === undefined ? {} : { assign: input.assign }),
      ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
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
