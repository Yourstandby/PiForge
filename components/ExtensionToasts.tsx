"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, CircleAlert, Info, X } from "lucide-react";
import { useI18n } from "./I18nProvider";

/** 扩展通过 ctx.ui.notify 发出的通知（已由 hook 去重、限量）。 */
export interface ExtensionToastItem {
  id: string;
  message: string;
  notifyType: "info" | "warning" | "error";
}

interface Props {
  items: ExtensionToastItem[];
  onDismiss: (id: string) => void;
}

/**
 * 扩展通知的统一出口。
 *
 * 旧版是「单槽 + 4s 定时 + 无差别样式」：一条新通知直接顶掉上一条，
 * info/warning/error 长得一样，超时硬消失，用户既分不清轻重，也来不及点。
 * 现在：
 *   - 队列（最多 3 条），后到的排队而不是顶掉前面的
 *   - 严重度决定图标、左侧色条、停留时长
 *   - 悬停暂停计时、可点叉关闭、进出都有过渡
 *   - 首行当标题，其余行用等宽字体（日志路径、任务列表）
 */
const SEVERITY = {
  info: { Icon: Info, accent: "#CBD5E1", icon: "#5B7089", ms: 5000 },
  warning: { Icon: AlertTriangle, accent: "#F3D3A8", icon: "#C2831F", ms: 8000 },
  error: { Icon: CircleAlert, accent: "#F0C9C4", icon: "#B42318", ms: 8000 },
} as const;

const VISIBLE_MAX = 3;

function ToastCard({ item, onDismiss }: { item: ExtensionToastItem; onDismiss: (id: string) => void }) {
  const { t } = useI18n();
  const view = SEVERITY[item.notifyType] ?? SEVERITY.info;
  const { Icon } = view;

  const [entered, setEntered] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const leavingRef = useRef(false);
  const timerRef = useRef<number | null>(null);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const close = useCallback(() => {
    if (leavingRef.current) return;
    leavingRef.current = true;
    clearTimer();
    setLeaving(true);
    window.setTimeout(() => onDismiss(item.id), 180);
  }, [clearTimer, item.id, onDismiss]);

  const arm = useCallback(
    (ms: number) => {
      clearTimer();
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        close();
      }, ms);
    },
    [clearTimer, close],
  );

  useEffect(() => {
    const raf = window.requestAnimationFrame(() => setEntered(true));
    return () => window.cancelAnimationFrame(raf);
  }, []);

  useEffect(() => {
    arm(view.ms);
    return clearTimer;
    // 只在挂载时启动一次计时；悬停/离开由事件重新计时。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const [head, ...rest] = item.message.split(/\r?\n/).filter((line, i) => i === 0 || line.trim());
  const shown = entered && !leaving;

  return (
    <div
      role="status"
      className={[
        "pointer-events-auto group relative flex w-[336px] max-w-[calc(100vw-32px)] items-start gap-2.5 overflow-hidden rounded-[10px]",
        "border border-[#E3E6EB] bg-white py-2.5 pl-3.5 pr-2.5 text-left",
        "shadow-[var(--shadow-popover)] transition-all duration-200 ease-out motion-reduce:transition-none",
        shown ? "translate-y-0 opacity-100" : "-translate-y-1.5 opacity-0",
      ].join(" ")}
      onMouseEnter={clearTimer}
      onMouseLeave={() => arm(2500)}
    >
      <span aria-hidden="true" className="absolute inset-y-0 left-0 w-[3px]" style={{ background: view.accent }} />
      <Icon size={13} strokeWidth={2.1} aria-hidden="true" className="mt-[3px] shrink-0" style={{ color: view.icon }} />
      <div className="min-w-0 flex-1">
        <div className="text-[12.5px] font-medium leading-[18px] text-ink [overflow-wrap:anywhere]">{head}</div>
        {rest.length > 0 && (
          <div className="mt-1 space-y-0.5">
            {rest.map((line, i) => (
              <div key={i} className="font-mono text-[11px] leading-[16px] text-[#8B93A1] [overflow-wrap:anywhere]">
                {line}
              </div>
            ))}
          </div>
        )}
      </div>
      <button
        type="button"
        onClick={close}
        aria-label={t("extToast.dismiss")}
        className="-mr-0.5 -mt-0.5 shrink-0 rounded-md p-1 text-[#9AA1AC] opacity-0 transition-opacity hover:bg-[#F1F3F6] hover:text-[#4B5563] focus-visible:opacity-100 group-hover:opacity-100"
      >
        <X size={12} strokeWidth={2.4} aria-hidden="true" />
      </button>
    </div>
  );
}

export default function ExtensionToasts({ items, onDismiss }: Props) {
  const visible = items.slice(-VISIBLE_MAX);
  if (visible.length === 0) return null;
  return (
    <div
      aria-live="polite"
      className="pointer-events-none fixed left-1/2 top-11 z-[900] flex -translate-x-1/2 flex-col items-center gap-2"
    >
      {visible.map((item) => (
        <ToastCard key={item.id} item={item} onDismiss={onDismiss} />
      ))}
    </div>
  );
}
