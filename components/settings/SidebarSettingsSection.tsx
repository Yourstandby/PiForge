"use client";

import { useEffect, useState } from "react";
import { useI18n } from "../I18nProvider";
import type { TranslationKey } from "@/lib/i18n";
import type { ProjectSortMode } from "@/lib/sidebar-preferences";
import { useSidebarPreferences } from "../session-sidebar/useSidebarPreferences";
import {
  SettingsRow as Row,
  SettingsSectionTitle as SectionTitle,
  SettingsSegmented as Segmented,
  SettingsToggle as Toggle,
} from "./SettingsPrimitives";

const SORT_OPTIONS: ReadonlyArray<{ labelKey: TranslationKey; value: ProjectSortMode }> = [
  { labelKey: "settings.sidebar.sort.name", value: "name" },
  { labelKey: "settings.sidebar.sort.recent", value: "recent" },
  { labelKey: "settings.sidebar.sort.manual", value: "manual" },
];

/**
 * 侧边栏 + 通知两节（搬自 t3 的「通用」页）。
 *
 * 侧边栏两项都是**已有偏好的入口**，不新增行为：排序/收纳本身由
 * `lib/sidebar-preferences.ts` 决定，这里只是把侧栏那个排序菜单搬进设置页。
 */
export function SidebarSettingsSection() {
  const { t } = useI18n();
  const [sidebar, setSidebar] = useSidebarPreferences();
  const [inApp, setInApp] = useState(true);

  useEffect(() => {
    let alive = true;
    void fetch("/api/desktop-settings", { cache: "no-store" })
      .then((response) => (response.ok ? response.json() : null))
      .then((data: { inAppNotifications?: unknown } | null) => {
        if (alive && typeof data?.inAppNotifications === "boolean") setInApp(data.inAppNotifications);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  const updateInApp = (next: boolean) => {
    setInApp(next);
    // 广播给 NotificationCenter：不用重开窗口就生效。
    window.dispatchEvent(new CustomEvent("piforge:in-app-notifications", { detail: { enabled: next } }));
    void fetch("/api/desktop-settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ inAppNotifications: next }),
    }).catch(() => {});
  };

  return (
    <>
      <section className="flex flex-col gap-2">
        <SectionTitle>{t("settings.sidebar.title")}</SectionTitle>
        <div className="settings-group">
          <Row label={t("settings.sidebar.sort")} hint={t("settings.sidebar.sortHint")}>
            <Segmented
              value={sidebar.sortMode}
              options={SORT_OPTIONS.map((option) => ({
                label: t(option.labelKey),
                value: option.value,
              }))}
              onChange={(value) => setSidebar((previous) => ({ ...previous, sortMode: value }))}
            />
          </Row>
          <Row label={t("settings.sidebar.autoCollapse")} hint={t("settings.sidebar.autoCollapseHint")}>
            <Toggle
              checked={sidebar.autoCollapse}
              onChange={(next) => setSidebar((previous) => ({ ...previous, autoCollapse: next }))}
              label={t("settings.sidebar.autoCollapse")}
            />
          </Row>
        </div>
      </section>

      <section className="flex flex-col gap-2">
        <SectionTitle>{t("settings.notify.title")}</SectionTitle>
        <div className="settings-group">
          <Row label={t("settings.notify.inApp")} hint={t("settings.notify.inAppHint")}>
            <Toggle checked={inApp} onChange={updateInApp} label={t("settings.notify.inApp")} />
          </Row>
        </div>
      </section>
    </>
  );
}
