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

/**
 * 派活正文里点了名的预设席位。
 *
 * 为什么需要它：面板派活原来只有一条路 —— 新建一张待批准的临时席位卡（agent-1）。
 * 而板上那四个预设席位（Coder/UI/QA/Ops）是常驻的，人写「@Coder 修一下」时意图
 * 明明就是"交给 Coder"，却要先批准再等它拉起。这里把"正文里点了哪一位"这件事
 * 收成一个纯函数，派活入口据此改走 assign: 路径（交给既有的 pendingSeatSpawns）。
 *
 * 判据刻意保守：只看开头的 @名 或正文里能被 findSeat 认出的席位列名，
 * 认错一次就会把活派给错误的常驻席位（烧 token、改错文件），宁可退回原流程。
 */
/** mention 与正文之间的分隔符：空白 + 中英文标点。判「整词」与抹 mention 共用一份。 */
const separator = new Set([...(" \t，。；、,;:！!？?")]);

export function seatTargetOf(text: string): { seatId: string; task: string } | null {
  const body = (text ?? "").trim();
  if (!body) return null;
  const flat = body.replace(/\s+/g, " ");

  /**
   * 开头点名：这才是「这条活交给谁」的写法，剩下的正文原样交给任务书。
   *
   * 必须**整词**（后面紧跟空白、标点或行尾）：`@ui的 改一下` 里的 `@ui的` 是一个词，
   * 人不是在点名 UI。`[a-z0-9_-]` 挡不住中日韩字，「@ui的」会被读成「@ui」，于是
   * 一句普通的话被派给常驻席位 —— 判整词只能看下一个字符是不是分隔符。
   */
  const lead = /^@([a-z][a-z0-9_-]*)/i.exec(flat);
  const leadSeat = lead ? findSeat(lead[1]!) : undefined;
  /* 读不到下一个字符（= 正文就一句 `@Coder`）也算整词：走下面 task 为空的 null 分支。 */
  const leadEnds = lead ? flat.charAt(lead[0].length) : "";
  if (lead && leadSeat && (!leadEnds || separator.has(leadEnds))) {
    const task = flat.slice(lead[0].length).trim();
    /* 只剩一句点名（「@Coder」）等于没说要干什么：返回 null 退回原流程，
       别拉起一个常驻席位让它自己找活。 */
    return task ? { seatId: leadSeat.id, task } : null;
  }

  /**
   * 句中也算（`这个 404 还没好，@UI 你看下`），但只认**整词**的 mention：
   * 前面是行首 / 空白 / 中文标点，后面紧跟空白、标点或行尾。
   *
   *   @ui的 改一下          → 不认（`@ui的` 是一个词，人不是在点名 UI）
   *   发给 @coder@… 看一眼   → 不认
   *   @qa-1 跑一下           → 不认
   *   A 改完 @QA             → 不认：句末那一位更像"回头叫人看一眼"，正文去掉 mention
   *                            只剩半句，派过去只会换回一句「要我看什么」
   *
   * 多个席位一起点名只认第一个 —— 要真并行请用结构化 assign。认错一次就会把活派给
   * 错误的常驻席位，所以这里宁可漏认，漏认的后果只是退回原流程（多一张待批准卡）。
   */
  /*
   * 用 exec 往右一格一格试，而不是一条带前瞻的正则一把抓：前瞻版在 `@ui的 改一下`
   * 这种「@名 + 粘着一个字」的正文上会把 `@ui` 当成整词（它后面的 `的` 也是非 ASCII
   * 字母，`[a-z0-9_-]` 挡不住），于是把一个普通词认成点名 —— 这就是乱派的来源。
   * 判整词的方式改成：吃掉 mention 之后，后面必须紧跟空白、标点或行尾。
   */
  const inline = /[\s，。；、,;:！!？?]@([a-z][a-z0-9_-]*)/gi;
  for (let hit = inline.exec(flat); hit !== null; hit = inline.exec(flat)) {
    const name = hit[1]!;
    const next = flat.charAt(hit.index + hit[0].length);
    /* 整词：后面紧跟着的必须是分隔符（或行尾），否则 `@ui的` 会被读成点名 UI。 */
    if (next && !separator.has(next)) continue;
    const seat = findSeat(name);
    if (!seat) continue;
    /* 抹掉之后没剩下活（正文就只有一句点名）：不派。 */
    const target = dropMention(flat, hit[0], seat.id);
    return target;
  }
  return null;
}

/**
 * 抹掉正文里那一处 mention，返回剩下的活。
 *
 * 为什么单独拆出来：求位置时不能把「分隔符」算进要删的区间 —— 那是上一句的标点，
 * 一起删掉会把两句话粘在一起（`还好，@UI 你看下` → `还好你看下`）。先按 row 的
 * 结尾长度反推出名字的起点，再只删名字本身。
 */
function dropMention(flat: string, row: string, seatId: string): { seatId: string; task: string } | null {
  const at = flat.indexOf(row);
  if (at < 0) return null;
  /* 「@ + 名字」这半段的长度：分隔符不算在内（它就是前面那个标点）。 */
  const start = at + row.length - (/(?:@[A-Za-z0-9_-]+)$/.exec(row)?.[0].length ?? row.length);
  const task = (flat.slice(0, start) + flat.slice(at + row.length))
    /* 标点后面不留空档：抹掉 mention 会留下一个空格，读起来是「还好， 你看下」。 */
    .replace(/([，。；、,;:！!？?])\s+/g, "$1")
    .trim();
  return task ? { seatId, task } : null;
}
