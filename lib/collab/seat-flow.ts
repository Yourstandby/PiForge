/**
 * 席位之间的自动流转：把 team.ts 里那个只用来显示的 `inbound` 标签升级成真状态机。
 *
 * 设计稿把交接写成 spec→brief→impl→gate，但代码里从来没人读它 —— 四个席位
 * 全是"等人点名才动"。这里补上"上一步的产出自动叫醒下一位"，同时把三件会
 * 出事的事情写死：
 *
 * 1. **只认 director / 人**。席位自己写回的结果不再触发流转，否则 QA 写一句带
 *    `impl` ref 的结论，会被当成下一轮的输入重新派给 Coder —— 无限套娃。
 * 2. **最多 3 跳**。一条需求串最长就是 coder→qa→ops，超过就停，post question 让人接手。
 * 3. **默认关闭**（`PIFORGE_SEAT_AUTOROUTE=1` 才开）。自动派活是真的起子 Agent、
 *    真烧 token、真改文件，不能靠"默认值"替用户做决定。
 *
 * 判定拿不准一律返回空：漏派一条只是要人再点一次，错派一条会多花一整轮 token。
 */
import type { BoardEntry } from "../../contract/domains/board.ts";
import { findSeat } from "./team.ts";

/** 交接标签 → 负责消费它的席位。镜像 team.ts 的 inbound，测试里锁住两边一致。 */
export const INBOUND_SEAT: Readonly<Record<string, string>> = {
  spec: "coder",
  brief: "ui",
  impl: "qa",
  gate: "ops",
};

/** 一条流转链最长几跳（含首跳）。 */
export const MAX_FLOW_HOPS = 3;

/** 让作者判断只认这两种：人不带 role，director 是 parent。 */
/**
 * 只有"派活方"的产出能接棒：人（user）、主 Agent（parent）、以及没写角色的老记录（""）。
 * 席位自己（subagent / fleet / worker）写完不接 —— 那是套娃。
 */
const ROUTE_AUTHOR_ROLES: readonly string[] = ["", "parent", "user"];

/**
 * 取这条记录声明的交接标签。
 *
 * 只认 `refs` 里的裸词（`"impl"` / `"inbound:impl"`），不认正文散文：正文里
 * 出现"impl"太容易了（"这个 impl 有问题"），认错就等于凭空起一个 Agent。
 */
export function inboundTags(entry: BoardEntry): string[] {
  const tags: string[] = [];
  for (const ref of entry.refs ?? []) {
    const raw = ref.trim().toLowerCase();
    const value = raw.startsWith("inbound:") ? raw.slice("inbound:".length) : raw;
    if (INBOUND_SEAT[value] && !tags.includes(value)) tags.push(value);
  }
  return tags;
}

export interface SeatFlowInput {
  entry: BoardEntry;
  /** 这条链已经走了几跳（调用方从内存里数，见 board-dispatch.ts）。 */
  hops?: number;
  /** 环境变量开关：`PIFORGE_SEAT_AUTOROUTE=1`。 */
  env?: Record<string, string | undefined>;
}

/**
 * 自动流转默认**开**（人确认过的工作流：A 干完自动交给 B）。
 *
 * 曾经默认关，理由是「自动派活真烧 token、真改文件，不能替用户做决定」。这条顾虑
 * 仍然成立，但它挡的不是默认值而是**无法收口**：现在每一跳都受三道上限约束
 * （只认派活方作者、同一条链最多 MAX_FLOW_HOPS 跳、同时出现两个交接标签一律不猜），
 * 而且每一跳都写进黑板可查。默认关的代价是——四个席位永远等人点名，所谓
 * 「默认工作流」实际从没跑起来过。
 *
 * 想关掉仍然可以：PIFORGE_SEAT_AUTOROUTE=0 / false / off。
 */
export function seatAutorouteEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const raw = (env.PIFORGE_SEAT_AUTOROUTE ?? "").trim().toLowerCase();
  return !(raw === "0" || raw === "false" || raw === "off");
}

/**
 * 这条记录该自动叫醒哪个席位（至多一个）。
 *
 * 不返回席位列的另一种情况：一条记录同时声明两个以上交接标签（`["impl","gate"]`），
 * 那是作者在描述链路而不是指定下一步，猜错方向比不猜更贵。
 */
export function nextSeat(input: SeatFlowInput): string | null {
  const env = input.env ?? process.env;
  if (!seatAutorouteEnabled(env)) return null;
  const entry = input.entry;
  if (entry.kind === "artifact" || entry.kind === "claim" || entry.kind === "grant") return null;
  if ((input.hops ?? 0) >= MAX_FLOW_HOPS) return null;
  if (!ROUTE_AUTHOR_ROLES.includes((entry.author?.role ?? "").trim().toLowerCase())) return null;

  const tags = inboundTags(entry);
  if (tags.length !== 1) return null;
  const seatId = INBOUND_SEAT[tags[0]!]!;
  /* 自己写完自己接：席位 post 时带了 `seat:qa` 这类 ref，说明它就是 QA 的产出。 */
  const selfRef = "seat:" + seatId;
  if ((entry.refs ?? []).some((ref) => ref.trim().toLowerCase() === selfRef)) return null;
  return findSeat(seatId) ? seatId : null;
}

/**
 * 流转任务书：告诉下一位"上一棒是谁、交的是什么"，否则它睁眼只有一句结论正文。
 *
 * 产出那条记录要自带 `seat:<id>` ref：下一位写完带了自己的席位列，就不会再被判成
 * 同一跳 —— 这是防套娃的第二道闸。
 */
export function seatHandoffTask(entry: BoardEntry, seatId: string): string {
  const from = entry.author?.name || entry.author?.id || "上一位";
  const tags = inboundTags(entry);
  const head = "接 " + from + " 的" + (tags[0] ?? "上一棒") + "：【" + (entry.summary?.trim() || "见黑板原文") + "】";
  const body = entry.text.trim();
  return body ? head + "\n\n原文：\n" + body : head;
}
