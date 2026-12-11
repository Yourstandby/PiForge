"use client";

/**
 * worker 当前态徽标：状态行归并出来的那一个答案（见 lib/collab/crew-status.ts）。
 *
 * 为什么与席位卡上原有的 status 并存：那个是从流事件推的「面板以为它在干嘛」，
 * 这个来自 worker 自己写的状态行 —— 它才是**声明**。两者不一致本身就是信息
 * （worker 说 blocked，面板还在转圈 = 面板的推断过期了），所以不做合并，直接并排显示。
 *
 * paused 到期后不再显示「等待中」：期限过了的等待是假的，写「暂停已到期」，
 * 让「它怎么还不动」变成一个能被处理的问题，而不是一句骗人的状态。
 */

import type { CrewStateView } from "@/hooks/useCollabHealth";

export const CREW_STATE_COLOR: Record<string, string> = {
  working: "#2563EB",
  "needs-decision": "#B45309",
  blocked: "#B42318",
  paused: "#6B7280",
  done: "#047857",
  failed: "#B42318",
  resolved: "#047857",
  unknown: "#9CA3AF",
};

export const CREW_STATE_LABEL: Record<string, string> = {
  working: "干活中",
  "needs-decision": "等你拍板",
  blocked: "被挡住",
  paused: "暂停",
  done: "已完成",
  failed: "失败",
  resolved: "已了结",
  unknown: "无状态行",
};

/** 徽标上那一个词。过期暂停不写「等待中」。 */
export function crewBadgeText(crew: CrewStateView): string {
  if (crew.expired) return "暂停已到期";
  return CREW_STATE_LABEL[crew.state] ?? crew.state;
}

/** 悬停时的一句话：状态行原文 + 来自第几行（能指回原话才有得查）。 */
export function crewBadgeTitle(crew: CrewStateView): string {
  const head = "状态行 #" + crew.sinceLine + "：" + (CREW_STATE_LABEL[crew.state] ?? crew.state);
  const body = crew.text?.trim();
  const tail = crew.expired ? "（paused 的期限已过，按「没在等」处理）" : crew.settled ? "（已收尾）" : "";
  return body ? head + " · " + body + tail : head + tail;
}

export function CrewStateBadge({
  crew,
  onJump,
}: {
  crew?: CrewStateView | null;
  /** 点徽标跳到该 worker 的最后一轮输出。 */
  onJump?: () => void;
}) {
  if (!crew || crew.state === "unknown" && !crew.expired) return null;
  const color = crew.expired ? CREW_STATE_COLOR.unknown! : (CREW_STATE_COLOR[crew.state] ?? CREW_STATE_COLOR.unknown!);
  const label = crewBadgeText(crew);
  const inner = (
    <>
      <i aria-hidden="true" className="inline-block h-1.5 w-1.5 shrink-0 rounded-full" style={{ backgroundColor: color }} />
      <span style={{ color }}>{label}</span>
      {/* key 只在「等你拍板」时有意义：那是能被点名关闭的那个决策。 */}
      {crew.state === "needs-decision" && crew.key ? (
        <span className="font-mono text-[10px] opacity-80">[key={crew.key}]</span>
      ) : null}
    </>
  );
  const cls = "inline-flex max-w-full items-center gap-1 truncate text-[11px] leading-4";
  return onJump ? (
    <button type="button" className={cls + " hover:underline"} title={crewBadgeTitle(crew)} onClick={onJump}>
      {inner}
    </button>
  ) : (
    <span className={cls} title={crewBadgeTitle(crew)}>
      {inner}
    </span>
  );
}
