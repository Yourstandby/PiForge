/**
 * Inline pi extension: `board` —— 多 agent 共用的一小块黑板。
 *
 * 为什么不是 domain tool：域路由表（browser/shell/fleet/orchestrator/memory）是按
 * 「旧工具名收缩」设计的，黑板是全新能力，没有旧名字要折叠，硬塞进域里只会让
 * `lib/domain-tools.ts` 的路由表多背一层翻译。
 *
 * 作者身份从 `ctx` 里取，而不是让模型自己写：模型不知道自己是谁，写错就会
 * 出现「A 冒充 B 声明文件所有权」这种最难查的假信息。子会话的归属由
 * board-scope.ts 折到父会话 —— 否则四个 worker 各写各的黑板，等于没协作。
 */
import { Type } from "typebox";
import { getAgentDir } from "./sdk-adapter.ts";
import type { ExtensionAPI, ExtensionFactory, InlineExtension } from "./sdk-adapter.ts";
import { BOARD_TOOL_NAME } from "./aux-tool-names.ts";
import { runBoardAction, type BoardActionInput } from "./board-actions.ts";
import { getRemoteBoardTransport } from "./board-transport.ts";
import { resolveBoardScope } from "./board-scope.ts";
import { getCollabBoard } from "./collab-board.ts";

export { BOARD_TOOL_NAME };

const KIND_LITERALS = [
  Type.Literal("note"),
  Type.Literal("claim"),
  Type.Literal("question"),
  Type.Literal("answer"),
  Type.Literal("artifact"),
];

const BoardParams = Type.Object({
  action: Type.Union([Type.Literal("post"), Type.Literal("read"), Type.Literal("wait")], {
    description: "post = 写一条；read = 取 since 之后的新记录；wait = 阻塞等到有新记录或超时。",
  }),
  text: Type.Optional(Type.String({ description: "action=post：正文（≤4000 字符）" })),
  kind: Type.Optional(
    Type.Union(KIND_LITERALS, {
      description: "claim=我要改这块 / note=进展 / question=提问 / answer=回答 / artifact=产出",
    }),
  ),
  refs: Type.Optional(
    Type.Array(Type.String(), { description: "外部锚点：仓库路径、commit、任务 id（≤20 条）" }),
  ),
  since: Type.Optional(
    Type.Number({ description: "read/wait：只返回 seq 大于它的记录；轮询时传上次拿到的 head" }),
  ),
  limit: Type.Optional(Type.Number({ description: "read：最多返回多少条（默认 50，上限 200）" })),
  timeoutMs: Type.Optional(Type.Number({ description: "wait：最长阻塞毫秒（默认 30000，上限 120000）" })),
  authorId: Type.Optional(Type.String({ description: "read/wait：只看某个作者" })),
});

export function createDesktopBoardFactory(): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    pi.registerTool({
      name: BOARD_TOOL_NAME,
      label: "Collab Board",
      description:
        "Shared append-only board for every agent on this task. Post claims before editing shared files, " +
        "read what siblings already posted, or wait for a reply. Cheap: one line per entry.",
      promptSnippet: "Read/write the shared board so sibling agents see your claims",
      promptGuidelines: [
        "Post a claim with refs before touching a file another agent may also be editing.",
        "Read with the head you already saw; do not re-read the whole board every turn.",
        "Do not use the board to chat; one line per fact, and put details in the task report.",
      ],
      parameters: BoardParams,
      defaultActive: true,
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const sessionId = ctx.sessionManager.getSessionId();
        /**
         * worker 进程：黑板不在本地（seq 只有 Host 能分配），整段转给 Host。
         * 这里刻意不碰本地 CollabBoard —— 在 worker 里开一份都等于开一块孤岛。
         */
        const remote = getRemoteBoardTransport();
        if (remote) {
          const { action, ...input } = params as BoardActionInput & { action: string };
          try {
            const result = await remote({
              op: action as "post" | "read" | "wait",
              input: input as Record<string, unknown>,
            });
            return {
              content: [{ type: "text" as const, text: result.text }],
              details: {
                kind: "board",
                action,
                sessionId,
                head: result.head,
                entries: result.entries,
                role: "worker",
              },
            };
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return {
              content: [{ type: "text" as const, text: `board error: ${message}` }],
              details: { kind: "board", action, sessionId, head: 0, entries: [], role: "worker", error: message },
            };
          }
        }
        const scope = resolveBoardScope(sessionId);
        const board = getCollabBoard(getAgentDir(), scope.board);
        try {
          const result = await runBoardAction(board, scope, sessionId, params as BoardActionInput);
          return {
            content: [{ type: "text" as const, text: result.text }],
            details: result.details,
          };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return {
            content: [{ type: "text" as const, text: `board error: ${message}` }],
            details: {
              kind: "board",
              action: params.action,
              sessionId: board.sessionId,
              head: board.head,
              entries: [],
              role: scope.role,
              error: message,
            },
          };
        }
      },
    });
  };
}

export function desktopBoardInlineExtension(): InlineExtension {
  return { name: "desktop-board", factory: createDesktopBoardFactory() };
}
