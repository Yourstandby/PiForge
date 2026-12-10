/**
 * 面板侧「见到派活就拉起席位」的幂等账本。
 *
 * 为什么需要它：这段判定原来全写在组件的 useRef 里 —— 组件一重挂载（切会话、
 * 两个人各开一栏、刷新视图），ref 就清空，板上**每一条历史 assign** 会被重新拉起
 * 一遍。舰队 8 个槽位本来就满着，于是同一句「席位 UI 拉起失败：Fleet is full」
 * 连刷四五条，人看到的是同一行报错铺满屏幕，以为出了四个不同的故障。
 *
 * 判据改成从黑板本身派生：「这条派活已经试过」本身就是一条写在板上的事实
 * （失败记录带 dispatch:failed，正文以「席位 <名> 拉起失败：」开头，且比派活更晚）。
 * 这条事实活过重挂载、活过刷新、也活过另一个面板实例，不再依赖任何内存状态。
 */
import type { BoardEntry } from "../../contract/domains/board.ts";
import { parseSeatAssignment } from "./assign.ts";
import { findSeat } from "./team.ts";

/** 面板自己写的派活结果：状态事实，不是引用（见 model.ts 的 visibleRefs）。 */
export const DISPATCH_FAILED_REF = "dispatch:failed";
export const DISPATCH_MISS_REF = "dispatch:miss";

/** 一条该真正拉起的派活。 */
export interface SeatSpawn {
  seatId: string;
  /** 派活那条记录在黑板上的序号：同一个席位换个 seq 就是一次新派活。 */
  seq: number;
  /** 席位任务书的正文（黑板原文）。 */
  text: string;
}

/**
 * 失败文案的唯一构造点。
 *
 * 正文前缀兼作幂等键（见 alreadyTried）：判重与阅读共用同一句，改一处两边一起改，
 * 否则「判重认得、人读不懂」这种漂移会重新把同一条错误刷上去。
 */
export function seatFailText(seatName: string, cause: string): string {
  return "席位 " + seatName + " 拉起失败：" + cause;
}

/**
 * 这条派活是否已经在板上留过失败记录。
 *
 * 只认**更晚**的失败记录：人把席位停掉、模型重新派一次（新的 seq），那是一次新尝试，
 * 该给新的失败留位置；而更早的失败说明不了这一次的结果。
 */
export function alreadyTried(board: readonly BoardEntry[], spawn: SeatSpawn): boolean {
  const seat = findSeat(spawn.seatId);
  if (!seat) return true;
  const needle = seatFailText(seat.name, "");
  return board.some(
    (entry) =>
      entry.seq > spawn.seq &&
      (entry.refs ?? []).some((ref) => ref.trim() === DISPATCH_FAILED_REF) &&
      entry.text.trim().startsWith(needle),
  );
}

/**
 * 这一轮真的该拉起的派活。
 *
 * 同一席位只留**最新**那条：板上连着三条 assign:ui 时，前两条已经被第三条取代，
 * 逐条拉起只会让同一个席位抢着改同一批文件（而且失败文案会按条数翻倍）。
 */
export function pendingSeatSpawns(board: readonly BoardEntry[]): SeatSpawn[] {
  const latest = new Map<string, SeatSpawn>();
  for (const entry of board) {
    const assignment = parseSeatAssignment(entry);
    if (!assignment) continue;
    latest.set(assignment.seatId, {
      seatId: assignment.seatId,
      seq: entry.seq,
      text: assignment.text,
    });
  }
  return [...latest.values()].filter((spawn) => !alreadyTried(board, spawn));
}
