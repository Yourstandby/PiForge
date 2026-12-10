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
/** 三档的中文名：直接把 ask/auto/off 印在按钮上，人得先知道这三个英文词是什么才敢点。 */
const POLICY_LABEL = {
  ask: "collab.recruit.policyAsk",
  auto: "collab.recruit.policyAuto",
  off: "collab.recruit.policyOff",
} as const satisfies Record<Policy, string>;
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

  /*
   * 一条横排，不再换行。
   *
   * 原来这条是 flex-wrap:wrap + 四个标签（「招募策略」标签 / 占用 0/8 / ask auto off /
   * 招募按钮）再加条件出现的 .rb-note：右栏实测 360–420px 宽时总宽超出一行，于是
   * 「招募策略」独占第一行，档位与按钮掉到第二行、被 .board-body 的 overflow-x:hidden
   * 从右边缘切掉（截图里那个只露出半截的「招募」）。现在收成三段固定内容，
   * 标签只在宽栏出现，理由写在 CSS 那侧的容器查询里。
   */
  return (
    <div className="recruit-bar">
      <span className="rb-sig" aria-hidden="true" data-over={blocked === "limitParent" ? "true" : "false"}>
        <i />
        {t("collab.recruit.policy")}
      </span>
      {/* 计数按「本会话在跑 / 席位+招募额度」显示，与按钮的拦截条件同一口径。 */}
      {/* 0/8 单独摆着是悬空的：它其实是「本会话在跑的席位 / 每主 Agent 上限」。 */}
      <span
        className="rb-occ"
        title={"本会话在跑的席位 " + activeChildren.length + " / 上限 " + limits.perParent}
        aria-label={"席位 " + activeChildren.length + " / 上限 " + limits.perParent}
      >
        席位 {activeChildren.length}/{limits.perParent}
      </span>
      <div className="seg seg-xs" role="group" aria-label={t("collab.recruit.policy")}>
        {(["ask", "auto", "off"] as const).map((option) => (
          <button
            key={option}
            type="button"
            aria-pressed={policy === option}
            title={t(POLICY_LABEL[option])}
            onClick={() => setPolicy(option)}
          >
            {t(POLICY_LABEL[option])}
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
        {/* 按钮文案不再随档位变：同一颗按钮在 ask 叫「招募」、切到 auto 又叫「派生」，
            人以为点了会做两件不同的事。动作只有一个 —— 招募。 */}
        {busy ? t("collab.recruit.spawning") : t("collab.recruit.action")}
      </button>
      {/*
        阻塞原因自带一块底板（.rb-note[data-tone]）。

        原来它是一串裸琥珀字，跟在「招募」按钮后面：外层 .recruit-bar 是 nowrap，
        这条虽然被单独 order:9 flex-basis:100% 撑到第二行，却和板头那排
        「运行中/思考中/空闲」挤在同一个视觉高度上 —— 两句话挨着读，人只看到
        「招募…关闭…思考中」糊成一片。现在给它自己的底、自己的左缘、开头的圆点，
        读起来是「这一条的状态说明」，不是接在按钮后面的半句话。
      */}
      {blockedReason && (
        <span className="rb-note" data-tone={policy === "off" ? "off" : "blocked"} role="status">
          <i aria-hidden="true" />
          <span className="rb-note-text">{blockedReason}</span>
          {blocked === "limitParent" && <span className="rb-flag">超阈值</span>}
        </span>
      )}
      {error && (
        <span className="rb-note" data-tone="error" role="alert">
          <i aria-hidden="true" />
          <span className="rb-note-text">{error}</span>
        </span>
      )}
    </div>
  );
}
