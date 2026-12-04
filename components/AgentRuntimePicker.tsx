"use client";

/**
 * 设置页「Agent 底座」分段控件。
 *
 * 自给自足：自己拿 `/api/runtimes` 的可用性、自己 PUT desktop-settings，
 * 不把状态塞进 GeneralSettingsModal 那一坨已经七百行的 state 里。
 * 不可用的底座置灰并给出原因 —— 「点了没反应」比「明说没装」更难解释。
 *
 * 切换要重启才生效（pi 在进程内，rpi 是绑会话的长驻子进程），所以选完立刻
 * 在下方留一句提示，而不是假装已经切好了。
 */
import { useCallback, useEffect, useState } from "react";
import type { AgentRuntimeId, AgentRuntimeStatus } from "@/lib/agent-runtimes";
import { setCachedDefaultAgentRuntime } from "../hooks/useTabAgentRuntime.ts";
import { runtimeFeatures } from "@/lib/agent-runtimes";
import { useI18n } from "./I18nProvider";

interface RuntimesResponse {
  default: AgentRuntimeId;
  selected: AgentRuntimeId;
  runtimes: AgentRuntimeStatus[];
}

const OPTION_BASE =
  "flex h-6 items-center gap-1 rounded-[7px] px-2.5 text-[11px] leading-none transition-colors duration-150";

function optionClass(selected: boolean, available: boolean): string {
  if (!available) return OPTION_BASE + " cursor-not-allowed text-ink-faint/60";
  if (selected) {
    return OPTION_BASE + " bg-white text-ink shadow-[0_1px_2px_rgba(0,0,0,0.06)] ring-1 ring-black/5";
  }
  return OPTION_BASE + " text-ink-muted hover:text-ink";
}

export function AgentRuntimePicker() {
  const { t } = useI18n();
  const [data, setData] = useState<RuntimesResponse | null>(null);
  const [selected, setSelected] = useState<AgentRuntimeId>("pi");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    fetch("/api/runtimes")
      .then((response) => (response.ok ? (response.json() as Promise<RuntimesResponse>) : null))
      .then((payload) => {
        if (!payload) return;
        setData(payload);
        setSelected(payload.selected);
      })
      .catch(() => {
        /* 离线或 Host 未就绪：保持默认，不打断设置页 */
      });
  }, []);

  const choose = useCallback(async (next: AgentRuntimeId) => {
    setSelected(next);
    setSaving(true);
    try {
      const response = await fetch("/api/desktop-settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ agentRuntime: next }),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      // 写盘成功才让下一次发送读到新值：缓存是模块级的，不更新就得刷新页面。
      setCachedDefaultAgentRuntime(next);
    } catch {
      /* 乐观更新；下次打开重新读 */
    } finally {
      setSaving(false);
    }
  }, []);

  const labels: Record<AgentRuntimeId, string> = {
    pi: t("settings.core.runtimePi"),
    rpi: t("settings.core.runtimeRpi"),
  };

  const pendingRestart = data != null && selected !== data.default;
  const options: AgentRuntimeStatus[] = data?.runtimes ?? [
    { id: "pi", available: true, version: null, binaryPath: null, features: [...runtimeFeatures("pi")] },
  ];

  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between gap-3">
        <span className="text-[12px] text-ink">{t("settings.core.runtime")}</span>
        <div className="flex items-center gap-0.5 rounded-[9px] bg-[#F5F5F7] p-0.5">
          {options.map((runtime) => {
            const isSelected = selected === runtime.id;
            return (
              <button
                key={runtime.id}
                type="button"
                disabled={!runtime.available || saving}
                onClick={() => void choose(runtime.id)}
                title={
                  runtime.available
                    ? runtime.binaryPath ?? undefined
                    : runtime.unavailableReason ?? t("settings.core.runtimeUnavailable")
                }
                className={optionClass(isSelected, runtime.available)}
                aria-pressed={isSelected}
              >
                <span>{labels[runtime.id]}</span>
                {runtime.available && runtime.version && (
                  <span className="text-[10px] text-ink-faint">{runtime.version}</span>
                )}
                {!runtime.available && (
                  <span className="text-[10px]">{t("settings.core.runtimeUnavailable")}</span>
                )}
              </button>
            );
          })}
        </div>
      </div>
      <p className="text-[11px] leading-4 text-ink-faint">
        {pendingRestart ? t("settings.core.runtimeRestart") + " · " : ""}
        {t("settings.core.runtimeHint")}
      </p>
    </div>
  );
}

export default AgentRuntimePicker;
