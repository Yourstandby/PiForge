"use client";

import { useEffect, useState } from "react";
import { sendCollabLane } from "@/lib/collab/dispatch";

/**
 * 泳道切换入口。
 *
 * 面板不自己判断能不能切：闸门（streaming / 脏工作区）在 Host 侧，这里只把
 * 结论显示出来。被拦时把原因与文件数写在按钮下方，而不是静默回弹 ——
 * 「点了没反应」是这条路径上最糟的反馈。
 */
export function LaneSwitch(props: {
  sessionId: string | null;
  /** 黑板上的真实模式：刷新后按钮不能还停在默认值上，否则显示与 Host 的实际泳道错位。 */
  initialMode: "solo" | "collab";
  labels: { solo: string; collab: string };
  /**
   * 前缀标签。标签栏那排「单 Agent / 协作」是视图开关，这里换的是会话泳道 ——
   * 两组按钮长得一样、含义完全不同。不标一行字，人只会以为这是同一个开关的副本，
   * 于是看到「界面在协作、这里还写着单 Agent」就当成功能没接上。
   */
  label?: string;
  /** 悬浮说明：说清两条泳道各自意味着什么，尤其「单 Agent 泳道还留着写工具」。 */
  hint?: string;
  /**
   * 外部给的提示（进协作界面自动跟随时没切成）。
   *
   * 自动跟随失败必须说出来：人以为「进协作就是协作」，实际还停在单 Agent 泳道，
   * 不写一行字就等于静默回因为按钮显示的是真实的黑板状态。
   */
  notice?: string | null;
  /**
   * 人手动切成功之后回调。
   *
   * 面板要拿它把选择记到标签上：不记的话，切一次标签回来，默认跟随又把人手动
   * 选的单 Agent 泳道覆盖掉，等于这个按钮只在当前停留内有效。
   */
  onManualSwitch?: (mode: "solo" | "collab") => void;
}) {
  const [mode, setMode] = useState<"solo" | "collab">(props.initialMode);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(props.notice ?? null);

  /* 自动跟随的结论由外面算，这里只负责显示；人能自己切之后以人点的为准。 */
  useEffect(() => {
    setNotice(props.notice ?? null);
  }, [props.notice]);

  /* 黑板变了就跟随：另一个标签页或 Host 侧切了模式，这里要跟上。 */
  useEffect(() => {
    setMode(props.initialMode);
  }, [props.initialMode]);

  async function switchTo(next: "solo" | "collab") {
    if (!props.sessionId || busy || next === mode) return;
    setBusy(true);
    setNotice(null);
    try {
      const result = await sendCollabLane(props.sessionId, next);
      if (result.ok) {
        const settled = result.mode === "collab" ? "collab" : "solo";
        setMode(settled);
        props.onManualSwitch?.(settled);
      } else if (result.reason === "busy") {
        setNotice("主 Agent 正在跑，等这一轮结束再切");
      } else if (result.reason === "dirty") {
        const files = result.blockedBy ?? [];
        setNotice("有未提交改动（" + files.length + " 个文件）：先提交或 stash");
      } else {
        setNotice("切换失败：" + (result.reason ?? "未知原因"));
      }
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <span
      className="relative flex shrink-0 items-center gap-1"
      title={props.hint}
      role="group"
      aria-label={props.label}
    >
      {props.label ? (
        <span className="text-[10px] leading-none text-[#9AA3B0]">{props.label}</span>
      ) : null}
      {(["collab", "solo"] as const).map((option) => (
        <button
          key={option}
          type="button"
          disabled={busy}
          aria-pressed={mode === option}
          onClick={() => void switchTo(option)}
          className={
            "h-5 rounded-[6px] border px-1.5 text-[11px] leading-none transition-colors disabled:opacity-50 " +
            (mode === option
              ? "border-[#C7CBF5] bg-[#F7F8FE] text-[#4F46E5]"
              : "border-[#E1E6EE] text-[#4B5563] hover:bg-[#F2F3F6]")
          }
        >
          {option === "collab" ? props.labels.collab : props.labels.solo}
        </button>
      ))}
      {notice ? (
        <span className="absolute left-0 top-6 z-10 whitespace-nowrap rounded-[6px] border border-[#F3D9A4] bg-[#FFFBF0] px-2 py-1 text-[10px] text-[#92400E]">
          {notice}
        </span>
      ) : null}
    </span>
  );
}
