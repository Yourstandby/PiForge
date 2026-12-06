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
import { activeSubagents, realSubagents } from "@/lib/collab/recruit";
import { useI18n } from "../I18nProvider";

const POLICY_KEY = "piforge.collab.recruitPolicy";
const LIMITS = { perParent: 2, global: 9 } as const;

type Policy = "ask" | "auto" | "off";
export interface PendingRecruit {
  id: string;
  name: string;
  task: string;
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
  const over = activeChildren.length >= LIMITS.perParent;
  const blockedReason = !cwd
    ? t("collab.recruit.noCwd")
    : over
      ? t("collab.recruit.limitParent", { count: LIMITS.perParent })
      : activeChildren.length >= LIMITS.global
        ? t("collab.recruit.limitGlobal", { count: LIMITS.global })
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
      <span className="rb-sig" data-over={over ? "true" : "false"}>
        <i aria-hidden="true" />
        {t("collab.recruit.policy")}
      </span>
      <span className="rb-occ" aria-label={"全局占用 " + activeChildren.length + " / " + LIMITS.global}>
        {activeChildren.length}/{LIMITS.global}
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
          {over && <span className="rb-flag">超阈值</span>}
        </span>
      )}
      {error && <span className="rb-note">{error}</span>}
    </div>
  );
}
