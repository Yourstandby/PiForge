"use client";

/**
 * 标签栏右端的「单 Agent / 协作」分段开关。
 *
 * 纯展示：值由调用方持有（见 hooks/useAgentCollaboration.ts），这里只负责
 * 视觉与可访问性。
 *
 * 造型取向：不要胶囊套白底。外面套一层灰底、选中项再叠白底 + 细描边 + 轻阴影，
 * 是网页里模拟「卡片浮起」的做法，桌面应用里读起来像另一个产品塞进来的控件。
 * 现在两边都不带容器：选中项用一层浅底表态，未选中项只有文字，hover 才加深。
 */
import type { TranslationKey } from "@/lib/i18n";
import { useI18n } from "./I18nProvider";

export type CollaborationMode = "single" | "collab";

const OPTIONS: ReadonlyArray<{ value: CollaborationMode; labelKey: TranslationKey; hintKey: TranslationKey }> = [
  { value: "single", labelKey: "collab.single", hintKey: "collab.singleHint" },
  { value: "collab", labelKey: "collab.collab", hintKey: "collab.collabHint" },
];

const OPTION_BASE =
  "flex h-6 items-center rounded-[6px] px-2 text-[12px] leading-none transition-colors duration-150";

interface Props {
  value: CollaborationMode;
  onChange: (next: CollaborationMode) => void;
}

export function CollabModeToggle({ value, onChange }: Props) {
  const { t } = useI18n();
  return (
    <div role="radiogroup" aria-label={t("collab.modeLabel")} className="flex h-6 shrink-0 items-center gap-0.5">
      {OPTIONS.map((option) => {
        const selected = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={selected}
            title={t(option.hintKey)}
            onClick={() => onChange(option.value)}
            className={`${OPTION_BASE} ${
              selected
                ? "bg-[var(--bg-hover)] font-medium text-[var(--text)]"
                : "font-normal text-[var(--text-muted)] hover:text-[var(--text)]"
            }`}
          >
            {t(option.labelKey)}
          </button>
        );
      })}
    </div>
  );
}

export default CollabModeToggle;
