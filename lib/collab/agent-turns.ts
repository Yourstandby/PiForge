/**
 * 过程条目 → 按 Agent 归桶的「回合段」。
 *
 * ① 为什么要它：左栏把每个工具调用渲染成一条独立记录，多个 Agent 同时干活时，
 *    同一个人的连续动作会被别人的条目隔开（UI → scope-nudge-ui → UI …），
 *    读下来根本看不出「谁在连续干活」，只看到一堆交错的行。按 Agent 归桶成段之后，
 *    一段就是一个人连续干的一段活，段头写「工具 ×N · 耗时」，点开才是明细。
 *
 * ② 时间窗为什么是 180s：段是「连续作业」的近似，不是会话。窗口太窄会把一次
 *    读文件 + 跑测试 + 改代码拆成三截；窗口太宽又会把「停了两小时回来接着干」的两段
 *    合成一段，读者以为中间一直在干活。180s 足够跨过单条子任务的思考间隙，
 *    又明显短于一次真正的停顿 —— 停两小时必须断开成新段。
 *
 * ③ 段内只放过程、不吞 board：派活与汇报是结论（board），结论要留在原位独立成行，
 *    读者一眼能扫到；把它们吸进段里折叠起来，就等于把「谁派的活、干完汇报了什么」
 *    藏进了一个需要点开的过程记录里。所以这里只处理 kind === "tool"，
 *    其余条目由调用方原位渲染。
 */
import type { BoardRole } from "@contract/domains/board";
import { formatDuration } from "./format-duration.ts";
import type { CollabStreamItem } from "./model.ts";

/** 相邻两条过程条目间隔超过它就断成新段（毫秒）。 */
export const TURN_WINDOW_MS = 180_000;

export interface AgentTurn {
  /** authorId + ":" + 段首条目 id —— 稳定且可复现。 */
  key: string;
  authorId: string;
  authorName: string;
  role: BoardRole;
  /** 段首时间。 */
  at: number;
  /** 只含 kind === "tool" 的条目，按时间顺序。 */
  items: CollabStreamItem[];
  /** = items.length。 */
  toolCount: number;
  /** 段首 -> 最后一条结束（last.at + (last.durationMs ?? 0)），<=0 时不设。 */
  durationMs?: number;
  /** 段内 tone === "fail" 的条数。 */
  failed: number;
}

/** 只有工具调用算「过程」；board / recruit 是结论，留在原位。 */
function isProcess(item: CollabStreamItem): boolean {
  return item.kind === "tool";
}

/**
 * 把过程条目按 Agent 分桶成段。
 *
 * 切段：每个作者一个桶，桶内按输入顺序比较相邻两条的时间差，
 * 差 > windowMs 就在此处断开成一个新段（等于 windowMs 仍算同一段）。
 * 排序：所有段按段首 at 升序；at 相同时用 key 字典序，保证输出稳定。
 */
export function groupAgentTurns(
  items: readonly CollabStreamItem[],
  windowMs: number = TURN_WINDOW_MS,
): AgentTurn[] {
  const byAgent = new Map<string, AgentTurn[]>();
  for (const item of items) {
    if (!isProcess(item)) continue;
    const buckets = byAgent.get(item.authorId) ?? [];
    const current = buckets[buckets.length - 1];
    const tail = current?.items[current.items.length - 1];
    if (current && tail && item.at - tail.at <= windowMs) {
      current.items.push(item);
      current.toolCount += 1;
      if (item.tone === "fail") current.failed += 1;
      continue;
    }
    buckets.push({
      key: item.authorId + ":" + item.id,
      authorId: item.authorId,
      authorName: item.authorName,
      role: item.role,
      at: item.at,
      items: [item],
      toolCount: 1,
      failed: item.tone === "fail" ? 1 : 0,
    });
    byAgent.set(item.authorId, buckets);
  }

  const out: AgentTurn[] = [];
  for (const buckets of byAgent.values()) {
    for (const turn of buckets) {
      const first = turn.items[0];
      const last = turn.items[turn.items.length - 1];
      if (first && last) {
        /* 时长唯一口径：段首 -> 段内最后一条结束（含它自己的 durationMs）。 */
        const end = last.at + (last.durationMs ?? 0);
        if (end - first.at > 0) turn.durationMs = end - first.at;
      }
      out.push(turn);
    }
  }
  out.sort((a, b) => a.at - b.at || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return out;
}

/** 段头那一行：「工具 ×N」+ 失败条数（有才写）+ 时长（有才写）。 */
export function turnHeadline(turn: AgentTurn): string {
  const parts = ["工具 ×" + turn.toolCount];
  if (turn.failed > 0) parts.push(turn.failed + " 失败");
  /* 判据不变：不足 0.1s 的抖动不报，免得一行数字比正文还吵。写法归口 formatDuration（自带单位）。 */
  if (turn.durationMs !== undefined && turn.durationMs >= 100) parts.push(formatDuration(turn.durationMs));
  return parts.join(" · ");
}

/** 段内要不要默认展开：有失败就必须看得见（失败不能藏在折叠里）。 */
export function turnExpandedByDefault(turn: AgentTurn): boolean {
  return turn.failed > 0;
}
