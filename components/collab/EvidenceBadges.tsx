"use client";

/**
 * 交证徽标：三档颜色 + 一个独立的复核标记。
 *
 * 原本长在 CollabStream 里，但右栏的交付卡也需要它 —— 同一条交付在左栏显示「验失败」、
 * 右栏什么都不显示，是这一版最常见的「两个地方讲两个故事」。抽出来共用，判定仍旧只有
 * 一份（lib/collab/model.ts 的 evidence 折叠）。
 *
 * 三档不能合并：
 *   ok   = 验过且通过（可以放过）
 *   fail = 验过但红了（**先修红**，比没验过更该被看见）
 *   none = 交付了但没验（最常见的假完成）
 * 复核另给一个独立小标记：验过 ≠ 被人看过，两件事混在一起就分不清该叫谁来。
 */
export interface EvidenceLike {
  tone: "ok" | "fail" | "none";
  label: string;
  reviewed: boolean;
}

export function EvidenceBadges({ evidence }: { evidence?: EvidenceLike | undefined }) {
  if (!evidence) return null;
  const { tone, label, reviewed } = evidence;
  const toneText = tone === "ok" ? "已验" : tone === "fail" ? "验失败" : "未验";
  return (
    <span className="ml-1 inline-flex flex-wrap items-center gap-1 align-middle">
      <span
        className="rounded px-1 font-mono text-[10px] leading-4"
        data-evidence={tone}
        style={{
          /* 语义色来自 CSS 变量（app/collab-patches.css）：主题切换时跟着变。 */
          background: `var(--collab-evidence-${tone}-bg)`,
          color: `var(--collab-evidence-${tone}-ink)`,
        }}
        title={label || toneText}
      >
        {toneText}
        {label ? " · " + label : ""}
      </span>
      {reviewed && (
        <span
          className="rounded px-1 font-mono text-[10px] leading-4"
          data-evidence="reviewed"
          style={{
            background: "var(--collab-evidence-reviewed-bg)",
            color: "var(--collab-evidence-reviewed-ink)",
          }}
          title="有作者之外的席位复核过"
        >
          已复核
        </span>
      )}
    </span>
  );
}
