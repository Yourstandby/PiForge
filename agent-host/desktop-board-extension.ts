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
import { dispatchHint, dispatchSeatAgents, preflightDispatch } from "./board-dispatch.ts";
import { auditBoardDelivery } from "./delivery-audit.ts";
import { getRemoteBoardTransport } from "./board-transport.ts";
import { BOARD_KINDS } from "../contract/domains/board.ts";
import { resolveBoardScope } from "./board-scope.ts";
import { getCollabBoard } from "./collab-board.ts";

export { BOARD_TOOL_NAME };

/**
 * 从契约里的 BOARD_KINDS 派生，不再手抄一份：手抄时描述里只写了前五类，
 * 模型就照描述传 "blocker"，被 E_INVALID_PARAMS 拒掉（而且记录不会落盘）。
 */
const KIND_LITERALS = BOARD_KINDS.map((kind) => Type.Literal(kind));

const BoardParams = Type.Object({
  action: Type.Union([Type.Literal("post"), Type.Literal("read"), Type.Literal("wait")], {
    description: "post 写 / read 读 / wait 等",
  }),
  text: Type.Optional(Type.String({ description: "正文" })),
  kind: Type.Optional(
    Type.Union(KIND_LITERALS, {
      description: BOARD_KINDS.join("/") + "，默认 note",
    }),
  ),
  refs: Type.Optional(Type.Array(Type.String(), { description: "路径/commit" })),
  assign: Type.Optional(
    Type.Array(
      Type.Object({
        seat: Type.String({ description: "席位名（Coder/UI/QA/Ops 或子 agent）" }),
        task: Type.String({ description: "做什么，一句话" }),
        files: Type.Optional(Type.Array(Type.String(), { description: "改动文件" })),
      }),
      { description: "派活（≤12 条）" },
    ),
  ),
  lease: Type.Optional(
    Type.Array(Type.String(), { description: "claim 占文件；-前缀=释放" }),
  ),
  steal: Type.Optional(Type.Boolean({ description: "接过期占位" })),
  summary: Type.Optional(Type.String({ description: "一行汇报≤40字" })),
  detail: Type.Optional(Type.String({ description: "全文" })),
  since: Type.Optional(Type.Number({ description: "seq>since（上次 head）" })),
  limit: Type.Optional(Type.Number({ description: "条数，默认50" })),
  timeoutMs: Type.Optional(Type.Number({ description: "等待毫秒" })),
  authorId: Type.Optional(Type.String({ description: "按作者" })),
});

export function createDesktopBoardFactory(): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    pi.registerTool({
      name: BOARD_TOOL_NAME,
      label: "Collab Board",
      // 声明每轮都要重发：描述压到一行，指导只留一句（省下的是前缀缓存读的几百 token）。
      /* 声明每轮都进前缀，扩写前先看 board-actions.test.ts 的字符预算。 */
      description:
        "Shared append-only board: claim before editing, read siblings' claims, wait for replies. " +
        "summary 是流里唯一渲染的一行；长文放 detail",
      promptSnippet: "Claim shared files on the board so sibling agents see you",
      /* 只有一句：工具声明每轮都进前缀，多一句就是每轮多付一次（见 board-actions.test 的预算断言）。 */
      promptGuidelines: [
        "Act as director: delegate via `assign` (seat/task/files) on the first turn instead of doing it yourself.",
      ],
      parameters: BoardParams,
      // 按需发现：只以一行命名空间进 codemode 段，文档 api("board") / tool_search 现取。
      exposure: "deferred",
      defaultActive: false,
      namespace: {
        name: BOARD_TOOL_NAME,
        description: "Collab board: claim files, assign, post summary/report, read siblings",
      },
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
          /**
           * 派活兜底：写完板就判定一次要不要真的拉起席位子 Agent。
           * 不 await —— 写板是热路径，spawn 要起一整套会话，不能卡住工具返回。
           */
          const posted = result.details.action === "post" ? result.details.entries[0] : undefined;
          let text = result.text;
          if (posted) {
            const dispatchInput = {
              sessionId,
              entry: posted,
              cwd: typeof ctx.cwd === "string" && ctx.cwd ? ctx.cwd : null,
            };
            /**
             * 预检结果必须回到工具结果里，正反两面都要说。
             *
             * 真派发是 fire-and-forget 的（spawn 一整套会话不能卡住写板），于是以前
             * 工具只回一句"写板成功"：派成功时模型以为只是留了个备注，转手自己上手
             * 把席位的活干完；被拦下时也一样以为派出去了。两种情况都靠这一行区分。
             * 预检不 spawn、文件索引有缓存，便宜到可以 await。
             */
            const pre = await preflightDispatch(dispatchInput).catch(() => null);
            void dispatchSeatAgents(dispatchInput).catch((error: unknown) => {
              /* 不要静默：模型写板是派活最常用的入口，吞掉之后它只看到「写板成功」，
                 转手自己把席位的活干完 —— 面板上却是一张永远不动的卡。 */
              console.warn(
                "[board] dispatchSeatAgents failed",
                sessionId,
                error instanceof Error ? error.message : String(error),
              );
            });
            const hint = pre ? dispatchHint(pre) : null;
            if (hint) text = text + "\n\n" + hint;
            /**
             * 交付自动对账：这条记录带 commit 锚点时，立刻用 git 核一次越界。
             *
             * 和派活一样放在写板出口：席位交完就判，结论当场回到工具结果里 ——
             * 等人下次打开面板才发现越界，那时改动早已和别人的混在一起。
             */
            const audited = await auditBoardDelivery(dispatchInput).catch(() => null);
            if (audited) text = text + "\n\n⚠ " + audited;
          }
          return {
            content: [{ type: "text" as const, text }],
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
