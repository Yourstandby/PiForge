"use client";

/**
 * 人审门的两个按钮 —— 面板上直接批复，不用让模型在场。
 *
 * 为什么不复用「派人」的 pending 卡片：那份是**派活前**的确认（谁进场），
 * 这份是**干完之后**的验收（活对不对）。两者混在一张卡上，人会分不清自己批的是意图还是结果。
 *
 * 打回必须写理由：没有理由的打回等于让 worker 再猜一次，而它已经猜过一轮了。
 */
import { useState } from "react";
import { useLoopEnabled } from "@/hooks/useLoopEnabled";

export function LoopApprovalActions({ cwd, taskId, sessionId }: { cwd: string; taskId: string; sessionId?: string | null }) {
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<"approve" | "reject" | null>(null);
  const [error, setError] = useState<string | null>(null);
  /* 实验开关关掉时整块收起：不留一个点了没反应的批复入口。 */
  const loopEnabled = useLoopEnabled();

  const decide = async (decision: "approve" | "reject", feedback?: string) => {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/loop/decide", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cwd, taskId, decision, ...(feedback ? { feedback } : {}), ...(sessionId ? { sessionId } : {}) }),
      });
      const data = (await response.json().catch(() => ({}))) as { error?: string };
      if (!response.ok || data.error) throw new Error(data.error ?? "HTTP " + response.status);
      setDone(decision);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  if (!loopEnabled) return null;
  if (done) {
    return (
      <p className="mt-1 text-[11px] leading-4 text-[#6B7280]">
        {done === "approve"
          ? "已批准。重跑 loop_run 会接着往下派。"
          : "已打回，意见进了反馈账本。重跑 loop_run 会带着它重派。"}
      </p>
    );
  }

  return (
    <div className="mt-1 flex flex-wrap items-center gap-1">
      <button
        type="button"
        disabled={busy}
        onClick={() => void decide("approve")}
        className="rounded border border-[#C9E3D3] bg-[#F2FAF5] px-2 py-[2px] text-[11px] leading-4 text-[#2F6B4F] disabled:opacity-50"
      >
        批准
      </button>
      <button
        type="button"
        disabled={busy}
        onClick={() => {
          const reason = typeof window === "undefined" ? null : window.prompt("要改什么？（打回必须写理由）");
          if (reason && reason.trim()) void decide("reject", reason.trim());
        }}
        className="rounded border border-[#E8EAEE] bg-white px-2 py-[2px] text-[11px] leading-4 text-[#6B7280] disabled:opacity-50"
      >
        打回
      </button>
      {error && <span className="text-[11px] text-[#B4433A]">{error}</span>}
    </div>
  );
}
