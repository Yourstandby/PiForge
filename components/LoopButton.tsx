"use client";

/**
 * 对话栏右上角「Loop」按钮（由 Composer 的 loopSlot 插槽渲染）。
 *
 * 纯展示：启动/停止逻辑在调用方（Workbench）。三态共用一个位置：
 *   空闲 → 只有文字（hover 才有底）；在跑 → 胶囊 + 脉冲点，点一下停；
 *   有待批 → 琥珀胶囊 + 数字，点一下去看待批。
 * 视觉跟「单 Agent / 协作」那对开关同族：不套白卡片、不用红色（红只留给报错）。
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
  /** 有待批任务时点按钮 = 去看那些待批（批准入口在协作面板的派活回报里）。 */
  onOpenPending: () => void;
}

export function LoopButton({ running, busy, error, outcome, pending, onStart, onStop, onOpenPending }: Props) {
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

  const tone = pending
    ? ("warning" as const)
    : running
      ? ("accent" as const)
      : null;
  const chipStyle = tone
    ? {
        background: `color-mix(in srgb, var(--${tone}) 12%, transparent)`,
        borderColor: `color-mix(in srgb, var(--${tone}) 45%, transparent)`,
        color: "var(--text)",
      }
    : { borderColor: "transparent", color: "var(--text-muted)" };

  return (
    <span className="relative ml-1 inline-flex self-center">
      <button
        type="button"
        onClick={pending ? onOpenPending : running ? onStop : onStart}
        disabled={busy}
        aria-pressed={!!running}
        title={title}
        style={chipStyle}
        className={`mb-0.5 flex h-6 shrink-0 items-center gap-1.5 self-center rounded-full border px-2.5 text-[12px] leading-none transition-colors duration-150 disabled:opacity-50 ${
          tone ? "font-medium" : "font-normal hover:bg-[var(--bg-hover)] hover:text-[var(--text)]"
        }`}
      >
        {running && !pending && (
          <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-accent animate-pulse" />
        )}
        {busy ? t("loop.busy") : t(pending ? "loop.pendingShort" : running ? "loop.stop" : "loop.start")}
        {!!pending && <span className="font-mono text-[11px] leading-none">{pending}</span>}
      </button>
      {/* 被拦下来的原因要看得见，但不能在标签栏长驻红色：飘在下方，几秒后自动收。 */}
      {error && (
        <span
          role="alert"
          className="absolute right-0 top-full z-50 mt-1.5 w-max max-w-[260px] rounded-lg border border-border bg-[var(--material-popover)] px-2.5 py-1.5 text-[11px] leading-4 text-[var(--text-muted)] shadow-[0_8px_24px_rgba(0,0,0,0.18)]"
        >
          {error}
        </span>
      )}
    </span>
  );
}

export default LoopButton;
