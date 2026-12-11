/**
 * 泳道状态的持久化：黑板是唯一的真相。
 *
 * 不复用内存里的 laneFor：Host 重启、面板重挂、另一个进程读同一会话时，
 * 内存里的状态全没了，而「这个会话在协作模式」是会影响工具裁剪的事实。
 * 黑板本来就是 append-only 的事实流，最近一条 mode: ref 就是当前模式。
 *
 * 读的时候缺省给 solo —— 默认值必须是「不裁工具」，否则一个没有模式记录的
 * 普通会话会被当成 Director 处理。
 */
import type { BoardEntry } from "../contract/domains/board.ts";
import { existsSync } from "node:fs";
import { collabBoardPath, getCollabBoard } from "./collab-board.ts";
import { getAgentDir } from "./sdk-adapter.ts";
import { laneFor, modeRef, primeLane, resetLanesForTest, type LaneMode } from "./collab-lane.ts";

export function recordLane(sessionId: string, mode: LaneMode, text?: string, agentDir = getAgentDir()): void {
  getCollabBoard(agentDir, sessionId).post({
    author: { id: "agent:" + sessionId, name: "主 Agent", role: "parent" },
    kind: "note",
    text: text ?? (mode === "collab" ? "进入协作模式" : "退出协作模式"),
    summary: mode === "collab" ? "协作模式" : "单 Agent 模式",
    refs: [modeRef(mode)],
  });
}

/** 从板尾往前找第一条 mode: ref。读不到就是 solo。 */
export function readLane(sessionId: string, agentDir = getAgentDir()): LaneMode {
  /* 先看板文件在不在：getCollabBoard().read() 会给每个普通会话造一个空板，
     而"这个会话是不是协作"是每次应用工具集都要问一句的事。 */
  if (!existsSync(collabBoardPath(agentDir, sessionId))) return "solo";
  const page = getCollabBoard(agentDir, sessionId).read() as { entries?: BoardEntry[] };
  const entries = page.entries ?? [];
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const refs = entries[i]!.refs ?? [];
    if (refs.includes("mode:collab")) return "collab";
    if (refs.includes("mode:solo")) return "solo";
  }
  return "solo";
}

/**
 * 读板并把内存状态对齐（Host 重启后第一次用到这个会话时调用）。
 * 只在内存里没有过记录时才覆盖：同一进程内的切换不必再读一次板。
 */
export function hydrateLane(
  sessionId: string,
  agentDir = getAgentDir(),
  /**
   * 强制以板为准（并回写内存）。
   *
   * 为什么需要它：面板上切泳道发生在**另一个进程**里，本进程的内存在那次切换之后
   * 并没有被通知（它只在自己的 collab_lane 分支里写内存）。于是「内存里 at !== 0」
   * 只说明"这个进程自己切过"，不说明"板上现在是什么"。裁工具的出口每轮读一次板，
   * 才能保证人看到的协作模式与 Director 手里的工具集是同一件事。
   */
  options?: { refresh?: boolean },
): LaneMode {
  const memory = laneFor(sessionId);
  if (!options?.refresh && memory.at !== 0) return memory.mode;
  const persisted = readLane(sessionId, agentDir);
  if (!options?.refresh) return primeLane(sessionId, persisted).mode;
  /*
   * refresh：板上结论直接覆盖内存（primeLane 只在内存为空时写入，改判不了）。
   * 只能走 primeLane 之外的公共入口 —— lanes 是 collab-lane.ts 的模块私有状态，
   * 这里越界写会直接跑到运行时报错（单测已经钉住这一条）。
   */
  const primed = primeLane(sessionId, persisted);
  if (primed.mode === persisted) return persisted;
  resetLanesForTest();
  return primeLane(sessionId, persisted).mode;
}
