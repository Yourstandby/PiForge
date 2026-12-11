"use client";

/**
 * 入口聚合条：把「等人来拍板」的三类信号收成一条概览。
 *
 * 1. 待批准席位（卡片里那张招募卡）
 * 2. 未决提问（板子上还挂着的那条 question）
 * 3. 派发失败 / 卡住的出口（父层给的 notice + noticeAction）
 *
 * 职责边界写死：只展示 + 回调。它自己不记任何状态，也不替卡片做决定 ——
 * 卡片里的 DecisionPrompt 全部保留，bar 只负责「有几件事在等我 / 把我带过去」。
 * 零信号时返回 null，不占一行空白。
 */
import { useI18n } from "../I18nProvider";

/**
 * 第三类信号：黑板上的「需要人做决定」的两件事。
 *
 * 为什么单独一条而不是并进 pending / question：
 *   - stalled 是**租约过期**（会话崩了、文件占着没人放），处理动作是「接手或等人回来」；
 *   - unverified 是**交付了但没验**，处理动作是「补跑校验或找另一个席位复核」。
 * 两者都与「批准谁加入」节奏不同，混进同一行会让人不知道先做哪个。
 */
export interface TriageSignal {
  /** 机器码：决定图标与文案，也是测试的断言点。 */
  code: "stalled" | "unverified" | "open-question";
  count: number;
  /** 明细（文件名 / 交付标题），一行截断显示。 */
  detail?: string;
}

/** 待批准席位的最小形状：只用到名字，不需要整个 PendingRecruitRow。 */
export interface TriagePending {
  id: string;
  name: string;
  decision?: "pending" | "approved" | "rejected";
}

export function TriageBar({
  pending = [],
  denyReason,
  question,
  signals = [],
  notice,
  noticeTone,
  noticeAction,
  onScrollToPending,
}: {
  /** 待批准席位（已由调用方按 filter 之外的真实待办筛过：decision 为空才算待批）。 */
  pending?: readonly TriagePending[];
  /** 最近一次拒绝的原因：贴在第一行做一句解释，别让人猜「为什么还挂着」。 */
  denyReason?: string | undefined;
  /** 还挂在板上的提问原文；空 = 没有人在等我回话。 */
  question?: string | null;
  /** 租约过期 / 未验交付：等着人做决定的那两类（零信号时整条不渲染）。 */
  signals?: readonly TriageSignal[];
  /** 派发进度 / 失败 / 卡住的提示。 */
  notice?: string | null;
  /**
   * 提示的色调：busy = 派发中（琥珀 + 呼吸点），error = 失败/卡住（红点）。
   *
   * 进度条已经在说了「派到哪一步」，这一行只负责「有没有动静」——所以用点的心跳
   * 表示在跑，而不是让整行闪。行级的闪会抢读，而这里的信息量只有「还活着」。
   */
  noticeTone?: "info" | "busy" | "error" | undefined;
  /** 失败时的下一步按钮。 */
  noticeAction?: { label: string; onClick: () => void } | undefined;
  /** 点第一行：滚动到第一张待批卡（由 TaskThread 提供滚动实现）。 */
  onScrollToPending?: (() => void) | undefined;
}) {
  const { t } = useI18n();

  const waiting = pending.filter((row) => !row.decision);
  const pendingCount = waiting.length;
  const activeSignals = signals.filter((signal) => signal.count > 0);
  const hasQuestion = typeof question === "string" && question.trim().length > 0;
  const hasNotice = typeof notice === "string" && notice.trim().length > 0;

  /* 零信号：整条不渲染。空白的「0 件事在等你」比没有这条更吵。 */
  if (pendingCount === 0 && !hasQuestion && !hasNotice && activeSignals.length === 0) return null;

  const names = waiting
    .map((row) => row.name.trim())
    .filter((name) => name.length > 0)
    .join("、");

  return (
    <div className="triage-bar" role="status" aria-live="polite" aria-label={t("collab.decision.title")}>
      <div className="triage-list">
        {pendingCount > 0 && (
          <div className="triage-row" data-kind="pending">
            {onScrollToPending ? (
              <button
                type="button"
                className="triage-jump"
                onClick={onScrollToPending}
                title={t("collab.recruit.pending")}
              >
                <span className="triage-dot" aria-hidden="true" />
                <span className="triage-label">{t("collab.recruit.pending")}</span>
                <span className="triage-count">{pendingCount}</span>
                {names.length > 0 && <span className="triage-detail">{names}</span>}
              </button>
            ) : (
              <span className="triage-jump" data-static="true">
                <span className="triage-dot" aria-hidden="true" />
                <span className="triage-label">{t("collab.recruit.pending")}</span>
                <span className="triage-count">{pendingCount}</span>
                {names.length > 0 && <span className="triage-detail">{names}</span>}
              </span>
            )}
            {denyReason && <span className="triage-detail">{denyReason}</span>}
          </div>
        )}

        {hasQuestion && (
          <div className="triage-row" data-kind="question">
            <span className="triage-dot" aria-hidden="true" />
            <span className="triage-label">{t("collab.decision.title")}</span>
            <span className="triage-detail" title={question ?? undefined}>
              {question}
            </span>
          </div>
        )}

        {activeSignals.map((signal) => (
          <div className="triage-row" data-kind={signal.code} key={signal.code}>
            <span className="triage-dot" aria-hidden="true" />
            <span className="triage-label">
              {signal.code === "stalled"
                ? t("collab.triage.stalled")
                : signal.code === "unverified"
                  ? t("collab.triage.unverified")
                  : t("collab.decision.title")}
            </span>
            <span className="triage-count">{signal.count}</span>
            {signal.detail && (
              <span className="triage-detail" title={signal.detail}>
                {signal.detail}
              </span>
            )}
          </div>
        ))}

        {hasNotice && (
          /* data-tone：失败用红点，派发中用琥珀点 —— 同一行两件事不能长一样。 */
          <div className="triage-row" data-kind="notice" data-tone={noticeTone ?? "info"}>
            <span className="triage-dot" aria-hidden="true" />
            <span className="triage-detail">{notice}</span>
            {noticeAction && (
              <button type="button" className="triage-action" onClick={noticeAction.onClick}>
                {noticeAction.label}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
