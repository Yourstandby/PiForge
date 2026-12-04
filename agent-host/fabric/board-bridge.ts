/**
 * 跨机黑板的桥：把本机 CollabBoard 与 fabric 的交接条目互相翻译。
 *
 * 为什么跨机只能用「派活带快照 + 交付回传声明」，而不是实时双向同步：
 * 对端的 agent 在另一台机器上跑，每次读黑板都往返回路会把网络延迟叠进推理循环
 * （一轮十几次工具调用就是十几次往返），而跨机任务真正怕的是**两端改同一个文件**
 * —— 派活时把现有声明带过去就够了。代价是同秒级的互相看见没有，换来零新增往返。
 *
 * seq 不跨机传递语义：对端条目并入本机时由本机重新分配 seq，作者标 remote。
 * 否则两台机器的 seq 空间混在一起，since=N 立刻失去意义。
 */
import {
  FABRIC_BOARD_HANDOFF_MAX,
  FABRIC_BOARD_TEXT_MAX,
  type FabricBoardEntry,
} from "../../contract/domains/fabric.ts";
import { BOARD_KINDS, type BoardEntry, type BoardKind } from "../../contract/domains/board.ts";
import { getCollabBoard } from "../collab-board.ts";

/**
 * 远端子会话在**对方机器**上用的黑板键。
 *
 * 与 fabric-runner 里 spawn 的 parentSessionId 必须一致 —— 这里是唯一真源，
 * 改了这里就等于换了对方的黑板；写成两处字面量迟早会漂。
 */
export function fabricRemoteBoardKey(taskId: string): string {
  return `fabric-${taskId.slice(0, 8)}`;
}

/**
 * 把快照拼成 prompt 前缀。
 *
 * 为什么不作为独立字段一路传到 runner：远端真正消费它的地方只有一个（子会话的
 * 任务文本），多传一层就多一处会漂的接口；而 prompt 本身就是要给模型看的那段。
 */
export function boardPromptPrefix(entries: readonly FabricBoardEntry[]): string {
  if (entries.length === 0) return "";
  const lines = entries.map((entry) => `- [${entry.kind}] ${entry.author}: ${entry.text}`);
  return [
    "协作黑板（发起方机器上的最近声明，动手前先看，避免和那边改同一个文件）：",
    ...lines,
    "",
    "---",
    "",
  ].join("\n");
}

export function toFabricEntry(entry: BoardEntry): FabricBoardEntry {
  return {
    seq: entry.seq,
    kind: entry.kind,
    author: `${entry.author.role}/${entry.author.name}`,
    text: entry.text.length > FABRIC_BOARD_TEXT_MAX ? `${entry.text.slice(0, FABRIC_BOARD_TEXT_MAX - 1)}…` : entry.text,
  };
}

/** 读某块黑板的尾部（派活时带走的那一段）。 */
export function readLocalBoardTail(agentDir: string, sessionId: string): FabricBoardEntry[] {
  const board = getCollabBoard(agentDir, sessionId);
  const page = board.read({
    since: Math.max(0, board.head - FABRIC_BOARD_HANDOFF_MAX),
    limit: FABRIC_BOARD_HANDOFF_MAX,
  });
  return page.entries.map(toFabricEntry);
}

/** 远端 agent 这一轮在本机留下的声明（交付时回传给发起方）。 */
export function remoteBoardTail(agentDir: string, taskId: string): FabricBoardEntry[] {
  return readLocalBoardTail(agentDir, fabricRemoteBoardKey(taskId));
}

/**
 * 把对端回传的声明并入本机黑板。
 *
 * 作者统一标 `remote`，名字里保留对端自报的 `role/name`：它是另一台机器上的
 * 身份，本机无法验证，所以只能当"消息"看，不能当权限凭据。
 */
export function mergeIntoLocalBoard(
  agentDir: string,
  sessionId: string,
  entries: readonly FabricBoardEntry[],
): number {
  if (entries.length === 0) return 0;
  const board = getCollabBoard(agentDir, sessionId);
  let merged = 0;
  for (const entry of entries) {
    const kind = (BOARD_KINDS as readonly string[]).includes(entry.kind)
      ? (entry.kind as BoardKind)
      : "note";
    try {
      board.post({
        author: { id: `remote:${entry.author}`, name: entry.author, role: "remote" },
        kind,
        text: entry.text,
      });
      merged += 1;
    } catch {
      // 单条非法（超长 / 空）不拖累其余条目。
    }
  }
  return merged;
}
