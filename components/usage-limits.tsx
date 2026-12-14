"use client";

import { useI18n } from "./I18nProvider";
import type { UpstreamProviderUsage, UpstreamWindowUsage } from "@/lib/upstream-usage/types";

function resetText(window: UpstreamWindowUsage): string | null {
  const seconds =
    window.resetAfterSeconds ??
    (window.resetAt ? Math.max(0, Math.round((window.resetAt - Date.now()) / 1000)) : undefined);
  if (seconds == null || seconds <= 0) return null;
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.round((seconds % 3600) / 60);
  return hours > 0 ? hours + "h " + minutes + "m" : minutes + "m";
}

/** 「限制」页：上游额度（窗口进度条 + 重置倒计时 + 余额），数据来自现有上游用量。 */
export function UsageLimitsTab({ usages }: { usages: UpstreamProviderUsage[] }) {
  const { t } = useI18n();
  if (usages.length === 0) return <p className="ud-note">{t("usage.dash.limitsEmpty")}</p>;
  return (
    <ul className="ud-limits">
      {usages.map((item) => (
        <li key={item.provider} className="ud-limit">
          <div className="ud-limit-head">
            <span className="ud-limit-name">{item.providerName || item.provider}</span>
            {item.planType && <span className="ud-limit-plan">{item.planType}</span>}
          </div>
          {item.error ? (
            <p className="ud-limit-error">{item.error}</p>
          ) : (
            <div className="ud-limit-windows">
              {(item.windows ?? []).map((window, index) => {
                const reset = resetText(window);
                return (
                  <div key={window.id ?? window.label ?? index} className="ud-limit-window">
                    <div className="ud-limit-window-head">
                      <span>{window.label || window.id}</span>
                      <span className="ud-limit-window-meta">
                        {reset ? t("usage.dash.limitReset", { time: reset }) : ""}
                        <b>{Math.round(window.usedPercent)}%</b>
                      </span>
                    </div>
                    <div className="ud-limit-bar">
                      <span
                        className={
                          "ud-limit-bar-fill" + (window.usedPercent >= 90 ? " is-high" : "")
                        }
                        style={{ width: Math.max(0, Math.min(100, window.usedPercent)) + "%" }}
                      />
                    </div>
                  </div>
                );
              })}
              {(item.balance ?? []).map((balance) => (
                <div key={balance.currency} className="ud-limit-balance">
                  {t("usage.dash.limitBalance", { amount: balance.total + " " + balance.currency })}
                </div>
              ))}
              {item.rawLimit?.limit != null && (
                <div className="ud-limit-window-head">
                  <span className="ud-limit-window-meta">
                    {String(item.rawLimit.used ?? 0) + " / " + String(item.rawLimit.limit)}
                  </span>
                </div>
              )}
            </div>
          )}
        </li>
      ))}
    </ul>
  );
}
