"use client";

/**
 * 招募条（设计稿 .recruit-bar）：策略三档 + 占用 + 一个主按钮。
 *
 * - ask（默认）：先落一张虚线待批准卡，批准后才真的派生；
 * - auto：直接派生；
 * - off：入口只读，写明原因。
 *
 * 名额按设计稿：每个主 Agent 2 个、全局 9 个。触顶时按钮禁用并写明原因；
 * 键盘 A/R/N 统一由任务流板处理，这里不再重复监听，避免同一次按键派发两次。
 */
import { useEffect, useState } from "react";
import type { CollabAgent } from "@/lib/collab/model";
import { activeSubagents, realSubagents, recruitBlocked, resolveRecruitLimits } from "@/lib/collab/recruit";
import { useI18n } from "../I18nProvider";

const POLICY_KEY = "piforge.collab.recruitPolicy";


type Policy = "ask" | "auto" | "off";
export interface PendingRecruit {
  id: string;
  name: string;
  task: string;
  /** 批准/拒绝后卡片不消失，留在原地亮出结论 —— 设计稿的 approved / rejected 两态。 */
  decision?: "pending" | "approved" | "rejected";
}

function readPolicy(): Policy {
  if (typeof window === "undefined") return "ask";
  const stored = window.localStorage.getItem(POLICY_KEY);
  return stored === "auto" || stored === "off" || stored === "ask" ? stored : "ask";
}

export function RecruitBar({
  cwd,
  agents,
  pending,
  onPendingChange,
  onSpawn,
}: {
  cwd: string | null;
  agents: readonly CollabAgent[];
  /** 待批准卡放在上层（泳道里也要画），这里只负责排队。 */
  pending: readonly PendingRecruit[];
  onPendingChange: (next: PendingRecruit[]) => void;
  onSpawn: (target: { name: string; task: string }) => Promise<void>;
}) {
  const { t } = useI18n();
  const [policy, setPolicy] = useState<Policy>(readPolicy);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    window.localStorage.setItem(POLICY_KEY, policy);
  }, [policy]);

  /** 席位占位与 fleet 都不是"这个会话派出去的人"：口径集中在 lib/collab/recruit.ts。 */
  const children = realSubagents(agents);
  const activeChildren = activeSubagents(agents);

  /* 名额来自宿主设置（/api/desktop-settings）：席位 4 不占名额，招募另配 4，合计 8。
     读不到就用默认值 —— 不让设置接口抖动把招募按钮卡死。 */
  const [limits, setLimits] = useState(() => resolveRecruitLimits(null));
  useEffect(() => {
    let cancelled = false;
    fetch("/api/desktop-settings", { cache: "no-store" })
      .then((res) => res.json())
      .then((data: { collabRecruitSlots?: number; collabGlobalSlots?: number }) => {
        if (!cancelled) setLimits(resolveRecruitLimits(data));
      })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, []);

  const blocked = recruitBlocked(activeChildren.length, limits);
  const blockedReason = !cwd
    ? t("collab.recruit.noCwd")
    : blocked === "limitParent"
      ? t("collab.recruit.limitParent", { count: limits.perParent })
      : blocked === "limitGlobal"
        ? t("collab.recruit.limitGlobal", { count: limits.globalSlots })
        : policy === "off"
          ? t("collab.recruit.offHint")
          : null;

  const recruit = async () => {
    if (blockedReason || busy) return;
    const index = children.length + 1;
    /* 子 Agent 执行的第一个任务必须能直接落地：先读板、认领、再写回结果。 */
    const target = {
      name: "agent-" + index,
      task:
        "读取协作黑板（board 工具）最新的未完成记录，认领其中适合你的一项并执行；" +
        "每完成一步往 board post 一条记录，遇到阻塞就在 board 上提 question。",
    };
    if (policy === "ask") {
      onPendingChange([...pending, { id: "pending-" + Date.now(), ...target }]);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await onSpawn(target);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="recruit-bar">
      <span className="rb-sig" data-over={blocked === "limitParent" ? "true" : "false"}>
        <i aria-hidden="true" />
        {t("collab.recruit.policy")}
      </span>
      {/* 计数按「本会话在跑 / 席位+招募额度」显示，与按钮的拦截条件同一口径。 */}
      <span className="rb-occ" aria-label={"本会话在跑 " + activeChildren.length + " / " + limits.perParent}>
        {activeChildren.length}/{limits.perParent}
      </span>
      <div className="seg seg-xs" role="group" aria-label={t("collab.recruit.policy")}>
        {(["ask", "auto", "off"] as const).map((option) => (
          <button key={option} type="button" aria-pressed={policy === option} onClick={() => setPolicy(option)}>
            {option}
          </button>
        ))}
      </div>
      <button
        type="button"
        className="rb-go"
        onClick={() => void recruit()}
        disabled={Boolean(blockedReason) || busy}
        title={blockedReason ?? "挂载在当前主 Agent 下"}
      >
        {busy
          ? t("collab.recruit.spawning")
          : policy === "ask"
            ? t("collab.recruit.action")
            : t("collab.recruit.spawn")}
      </button>
      {blockedReason && (
        <span className="rb-note">
          {blockedReason}
          {blocked === "limitParent" && <span className="rb-flag">超阈值</span>}
        </span>
      )}
      {error && <span className="rb-note">{error}</span>}
    </div>
  );
}
