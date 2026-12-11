/**
 * 人说的话也进协作黑板。
 *
 * 为什么需要这一层：协作面板左栏读黑板、右栏任务流从黑板派生 tasks / 流水，而黑板
 * 原来只有「Agent 说了什么」——`board-mirror` 在 agent_end 把主 Agent 的回答写进去。
 * 人在主聊天里打的那句话从来没有写过板，于是左右两栏再实时，也不知道「人派了什么活」：
 * 对话里说「改一下登录」，右栏还是空的，看起来就是"联动不上"。
 *
 * 这里把同一件事补成一条 `task` 记录，作者角色是 `user`，和人手动写板一模一样 ——
 * 面板不需要新规则，`buildView` 的 tasks 派生本来就认 task 记录。
 *
 * 防噪声（对话不该把板子刷满）：
 *   - 只写"像派活的话"：跳过 /命令、空串、纯确认（继续、好、ok、thanks）；
 *   - 同一段话 2 分钟内不重复写（用户点重发、UI 重试都会撞上它）；
 *   - 会话从没用过黑板（文件不存在）就不创建 —— 打开普通会话不该多出黑板文件；
 *   - 写板失败一律吞掉：记一笔账不该让这一轮发不出去。
 */
import { existsSync } from "node:fs";
import { getAgentDir } from "./sdk-adapter.ts";
import { collabBoardPath, getCollabBoard, BoardError } from "./collab-board.ts";
import { isDispatchWrapper } from "../lib/collab/dispatch-hints.ts";
import { resolveBoardScope } from "./board-scope.ts";
import { summarize } from "../lib/collab/summary.ts";
import { BOARD_MAX_TEXT_CHARS } from "../contract/domains/board.ts";

/** 这些整句就是确认/寒暄，写进黑板只会让任务流长出一堆空活。 */
const TRIVIAL = /^(?:继续|好|好的|好滴|可以|行|收到|明白|ok|okay|yes|no|thanks|谢谢|嗯|嗯嗯|对|是)[。.!！?~]*$/i;
/** 同一段话的去重窗口：重发/重试不该变成两条 task。 */
const DEDUPE_WINDOW_MS = 2 * 60_000;

export type MirrorUserPromptOutcome =
  | "posted"
  | "skipped-empty"
  | "skipped-command"
  | "skipped-trivial"
  | "skipped-dispatch"
  | "skipped-no-board"
  | "skipped-duplicate";

export interface MirrorUserPromptInput {
  sessionId: string;
  /** 人这一轮输入的原文。 */
  text: string;
  /** 测试注入用；缺省取 getAgentDir()。 */
  agentDir?: string;
  /** 测试注入用；缺省 Date.now()。 */
  now?: number;
}

/**
 * 协作面板自己拼的「派活指令」也是从主聊天发出去的 prompt，但它不是人说的话。
 *
 * 那段包装长这样：`【协作黑板】人问了一句，直接回答。 #12 [note] 提交 github
 * 要求：先结论（≤3 句）… 不要拆解任务、不要 spawn_agent。` —— 整段写进黑板，
 * 任务流里就长出「【协作黑板】人问了…」这种机器指令当任务。而人真正说的那半句
 * （「提交 github」）在界面上本来就是单独一条 user 记录，不写板也丢不了。
 *
 * 判据取两处：开头的固定抬头，或末尾那几句只对模型说的要求。任一句单独出现
 * 就足够判定 —— 抬头被模型引用、或者有人手工复述指令，都不该当成新任务。
 */
const DISPATCH_WRAPPER_HEAD = /^【协作黑板】/;
/**
 * 特征串与文案同源（lib/collab/dispatch-hints.ts）：以前这里手抄正则，
 * `不要s*spawn_agent` 少了一个反斜杠，只靠「不要拆解任务」碰巧命中；
 * 一改文案就会漏判，任务流里长出「【协作黑板】人问了…」这种假任务。
 */
const DISPATCH_WRAPPER_HINTS = (text: string) => isDispatchWrapper(text);

/** 去空白与标点后取前 60 字：同一句话换行、换标点仍算同一条。 */
function head(value: string): string {
  return value.replace(/[\s#*`>，。：；、！？,.:;!?"'()（）【】\[\]]/g, "").slice(0, 60);
}

/**
 * 同步实现：`send({type:"prompt"})` 是热路径，黑板追加本来就是同步写一行。
 * 任何异常都降级成 `skipped-*`，绝不影响这次发送。
 */
export function mirrorUserPrompt(input: MirrorUserPromptInput): MirrorUserPromptOutcome {
  if (process.env.PIFORGE_BOARD_MIRROR === "0") return "skipped-empty";
  const raw = (input.text ?? "").trim();
  if (!raw) return "skipped-empty";
  /* 斜杠命令是给 Host 的指令，不是派给 Agent 的活。 */
  if (raw.startsWith("/")) return "skipped-command";
  if (TRIVIAL.test(raw)) return "skipped-trivial";
  /* 协作面板的派活包装：机器指令，不是人派的活。 */
  if (DISPATCH_WRAPPER_HEAD.test(raw) || DISPATCH_WRAPPER_HINTS(raw)) return "skipped-dispatch";

  try {
    const agentDir = input.agentDir ?? getAgentDir();
    const scope = resolveBoardScope(input.sessionId);
    const boardFile = collabBoardPath(agentDir, scope.board);
    if (!existsSync(boardFile)) return "skipped-no-board";

    const capped = raw.length > BOARD_MAX_TEXT_CHARS ? raw.slice(0, BOARD_MAX_TEXT_CHARS) : raw;
    const wanted = head(capped);
    const now = input.now ?? Date.now();
    const board = getCollabBoard(agentDir, scope.board);
    const tail = board.read({ limit: 8 }).entries;
    const duplicated = tail.some(
      (entry) =>
        entry.kind === "task" &&
        entry.author?.role === "user" &&
        /* 用绝对值：注入 now 的测试与 entry.at 的真实时钟不同源，方向不该影响判重。 */
        Math.abs(now - entry.at) <= DEDUPE_WINDOW_MS &&
        head(entry.text ?? "") === wanted,
    );
    if (duplicated) return "skipped-duplicate";

    board.post({
      author: { id: "user:" + scope.board, name: "你", role: "user" },
      kind: "task",
      text: capped,
      summary: summarize(capped),
      detail: capped,
    });
    return "posted";
  } catch (error) {
    if (process.env.PIFORGE_DEBUG_BOARD === "1") {
      console.error("[board-task]", error instanceof BoardError ? error.message : error);
    }
    return "skipped-empty";
  }
}
