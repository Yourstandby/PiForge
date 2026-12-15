"use client";

/**
 * 标签栏右端「Loop」按钮：位置在「单 Agent / 协作」右边。
 *
 * 纯展示：启动逻辑在调用方（Workbench），这里只管视觉、禁用态和错误提示。
 */
import { useI18n } from "./I18nProvider";

interface Props {
  onClick: () => void;
  busy?: boolean;
  error?: string | null;
}

export function LoopButton({ onClick, busy, error }: Props) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={busy}
      title={error ?? t("loop.startHint")}
      className={`mb-0.5 ml-1 h-6 shrink-0 self-center rounded-[6px] px-2 text-[12px] leading-none transition-colors duration-150 disabled:opacity-50 ${
        error
          ? "text-[var(--danger,#e5484d)]"
          : "font-normal text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text)]"
      }`}
    >
      {busy ? t("loop.busy") : t("loop.start")}
    </button>
  );
}

export default LoopButton;
