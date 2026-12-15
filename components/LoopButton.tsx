"use client";

/**
 * 标签栏右端「Loop」按钮：位置在「单 Agent / 协作」右边。
 *
 * 纯展示：启动/停止逻辑在调用方（Workbench）。running 时同一个按钮变成
 * 「停止 Loop」——不占用第二个位置，也不新增模式。
 */
import { useI18n } from "./I18nProvider";

interface Props {
  running?: boolean;
  busy?: boolean;
  error?: string | null;
  /** 上一条迭代的结局（complete / stalled / budget-exhausted …），只在跑完时显示。 */
  outcome?: string | null;
  /** 有几个任务挂着人审门在等人批。 */
  pending?: number;
  onStart: () => void;
  onStop: () => void;
}

export function LoopButton({ running, busy, error, outcome, pending, onStart, onStop }: Props) {
  const { t } = useI18n();
  const title =
    error ??
    (pending
      ? t("loop.pendingHint") + "：" + pending
      : running
        ? t("loop.stopHint")
        : outcome
          ? t("loop.lastOutcome") + "：" + outcome
          : t("loop.startHint"));
  return (
    <button
      type="button"
      onClick={running ? onStop : onStart}
      disabled={busy}
      aria-pressed={!!running}
      title={title}
      className={`mb-0.5 ml-1 flex h-6 shrink-0 items-center gap-1 self-center rounded-[6px] px-2 text-[12px] leading-none transition-colors duration-150 disabled:opacity-50 ${
        error
          ? "text-[var(--danger,#e5484d)]"
          : running
            ? "bg-[var(--bg-hover)] font-medium text-[var(--text)]"
            : "font-normal text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text)]"
      }`}
    >
      {running && !pending && <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-accent animate-pulse" />}
      {!!pending && <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-warning" />}
      {busy ? t("loop.busy") : t(running ? "loop.stop" : "loop.start")}
      {!!pending && <span className="font-mono text-[11px]">{pending}</span>}
    </button>
  );
}

export default LoopButton;
