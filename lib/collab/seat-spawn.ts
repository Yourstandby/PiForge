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
 * 这条派活是不是已经在 Host 的写板出口派过了 —— 也就是「归 Host，不归面板」。
 *
 * 两条派活路径必须互斥，否则同一个席位被拉起两份，抢同一批文件：
 *   - 模型侧（board 工具，role = parent / subagent / fleet / worker）：写板的那一刻
 *     Host 就派了（agent-host/board-dispatch.ts，会改文件的席位还各开一棵 worktree、
 *     串行类走席位队列）。面板再跟一手 = 两条会话改同一份代码。
 *   - 人侧（协作面板输入框，/api/board 把作者写成 role = user）：Host 的钩子只挂在
 *     模型的 board 工具上，人写板不触发它；而人写字只有面板这一个入口（面板必然开着），
 *     所以这一路归面板，用常驻 fleet 席位拉起来，人能接着续问。
 *
 * 历史记录可能没写角色（role = ""）：按人算，宁可面板兜一手，也不让活沉在板上。
 */
const HOST_DISPATCH_ROLES: ReadonlySet<string> = new Set(["parent", "subagent", "fleet", "worker"]);

export function hostDispatchesIt(entry: BoardEntry): boolean {
  return HOST_DISPATCH_ROLES.has((entry.author?.role ?? "").trim().toLowerCase());
}

/**
 * 这一轮真的该拉起的派活。
 *
 * 同一席位只留**最新**那条：板上连着三条 assign:ui 时，前两条已经被第三条取代，
 * 逐条拉起只会让同一个席位抢着改同一批文件（而且失败文案会按条数翻倍）。
 */
export function pendingSeatSpawns(board: readonly BoardEntry[]): SeatSpawn[] {
  const latest = new Map<string, { spawn: SeatSpawn; host: boolean }>();
  for (const entry of board) {
    const assignment = parseSeatAssignment(entry);
    if (!assignment) continue;
    latest.set(assignment.seatId, {
      spawn: { seatId: assignment.seatId, seq: entry.seq, text: assignment.text },
      host: hostDispatchesIt(entry),
    });
  }
  return [...latest.values()]
    /* 席位只留最新一条：最新那条归 Host，就整条不归面板 —— 前几版已被它取代。 */
    .filter((row) => !row.host)
    .map((row) => row.spawn)
    .filter((spawn) => !alreadyTried(board, spawn));
}

/** 一条「点了名、却落不了地」的派活：refs 里写了 assign:<x>，可 x 不是席位。 */
export interface SeatMiss {
  /** refs 里原样的那个 id（`ui-1`、uuid……）：写进正文，人才知道该改哪条记录。 */
  seatRef: string;
  seq: number;
}

/**
 * miss 文案的唯一构造点；末尾的 `（黑板 #seq）` 兼作幂等键。
 *
 * 和 seatFailText 一样，判重与阅读共用同一句：两边各写一套，迟早会漂成
 * 「判重认得、人读不懂」。
 */
export function seatMissText(seatRef: string, seq: number): string {
  return "派活未落地：认不出席位 " + seatRef + "（黑板 #" + seq + "）";
}

/**
 * 这条记录点了名，但点到的不是席位 —— 返回那个认不出的 id。
 *
 * 这里刻意比 parseSeatAssignment 的正则**宽**：解析器必须严格（认错一条会真的
 * 拉起一个子 Agent，烧 token、改文件），而这一层只负责回答「是不是说了派活却没说清
 * 派给谁」。所以 `assign:<uuid>`、`assign:ui-1` 这类历史写法都算 miss，而严格解析器
 * 本来就匹配不到 uuid 开头的数字，两边判据不同是正确的。
 */
function unknownSeatRef(entry: BoardEntry): string | null {
  for (const raw of entry.refs ?? []) {
    const match = /^assign:(?:seat:)?(\S+)$/i.exec(raw.trim());
    if (!match) continue;
    if (!findSeat(match[1]!)) return match[1]!;
  }
  return null;
}

/** 这条 miss 是不是已经在板上留过记录（同一 ref、同一 seq）。 */
function missReported(board: readonly BoardEntry[], miss: SeatMiss): boolean {
  const needle = seatMissText(miss.seatRef, miss.seq);
  return board.some(
    (entry) =>
      entry.seq > miss.seq &&
      (entry.refs ?? []).some((ref) => ref.trim() === DISPATCH_MISS_REF) &&
      entry.text.trim() === needle,
  );
}

/**
 * 这一轮该写进黑板的「没派出去」。
 *
 * 为什么非写不可：人 @ 了一个 id、refs 写成 `assign:<uuid>`，下游谁都认不出，
 * 于是既不 spawn 也不报错 —— 板上一条痕迹都没有，看起来就像派活成功了。
 * 主 Agent 也只能看到「没人接」，转手自己上手把活干完（CSS 被它改掉那次就是这样）。
 *
 * 同一 ref 只留最新一条：连着三条 `assign:<同一个坏 id>` 是同一个误会，逐条写等于刷屏。
 */
export function pendingSeatMisses(board: readonly BoardEntry[]): SeatMiss[] {
  const latest = new Map<string, SeatMiss>();
  for (const entry of board) {
    const seatRef = unknownSeatRef(entry);
    if (!seatRef) continue;
    latest.set(seatRef, { seatRef, seq: entry.seq });
  }
  return [...latest.values()].filter((miss) => !missReported(board, miss));
}
