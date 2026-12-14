"use client";

/**
 * pi 核心版本选择器：可自由升级 / 降级（以 pi 为核心的桌面端，核心版本不该被钉死）。
 *
 * - 版本列表来自 `/api/upstream/versions`（registry 全量版本，自带 30 分钟缓存）；
 * - 真正装包由 Electron Main 执行（Next 侧禁止 spawn），浏览器开发模式只给命令提示；
 * - 核心是构建期依赖，装完必须重启应用才生效 —— UI 不假装"热替换成功"；
 * - 打包版更进一步：核心被 esbuild 内联进 host bundle，装 node_modules 对运行期
 *   完全无效，所以打包版不提供选版本装包，只提供「更新应用」（复用 electron-updater）。
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { AlertTriangle, ArrowDownCircle, ArrowUpCircle, ChevronDown, RotateCcw } from "lucide-react";
import { SettingsButton } from "./settings/SettingsPrimitives";
import { compareVersions, isPrerelease } from "@/lib/version-compare";
import type { PiCoreVersionList } from "@/lib/upstream-version";
import { getElectronApi, type PiCoreApi, type PiCoreInstallResult } from "@/lib/electron-api";
import { useI18n } from "./I18nProvider";

interface PiCoreVersionPickerProps {
  local: string | null;
  latest: string | null;
  checking?: boolean;
  onRecheck?: () => void;
  /** 打包版：核心随应用版本发布，选择器改成「升应用」。 */
  packaged?: boolean;
}

export function PiCoreVersionPicker({ local, latest, checking, onRecheck, packaged }: PiCoreVersionPickerProps) {
  const { t } = useI18n();
  const [api, setApi] = useState<PiCoreApi | null>(null);
  const [list, setList] = useState<PiCoreVersionList | null>(null);
  const [target, setTarget] = useState<string>("");
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<string | null>(null);
  const [result, setResult] = useState<PiCoreInstallResult | null>(null);
  const [showPrerelease, setShowPrerelease] = useState(false);

  useEffect(() => {
    setApi(getElectronApi()?.piCore ?? null);
  }, []);

  useEffect(() => {
    let alive = true;
    fetch("/api/upstream/versions")
      .then((response) => (response.ok ? response.json() : null))
      .then((data: PiCoreVersionList | null) => {
        if (alive && data) setList(data);
      })
      .catch(() => {
        // 离线：只保留本地版本展示
      });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (!api) return undefined;
    return api.onProgress((chunk) => {
      const line = chunk.split(/\r?\n/).filter(Boolean).pop();
      if (line) setProgress(line.trim().slice(0, 120));
    });
  }, [api]);

  const current = local ?? list?.local ?? null;
  const versions = useMemo(() => {
    const all = list?.versions ?? [];
    return showPrerelease ? all : all.filter((version) => !isPrerelease(version));
  }, [list, showPrerelease]);

  const effective = target || versions[0] || current || "";
  const direction = current && effective ? compareVersions(effective, current) : 0;
  const recheck = useCallback(async () => {
    onRecheck?.();
    try {
      const response = await fetch("/api/upstream/versions?force=1");
      if (response.ok) setList((await response.json()) as PiCoreVersionList);
    } catch {
      // 保持旧列表
    }
  }, [onRecheck]);

  const install = useCallback(async () => {
    if (!api || !effective) return;
    setBusy(true);
    setResult(null);
    setProgress(t("settings.core.picker.callingNpm"));
    try {
      const outcome = await api.install(effective);
      setResult(outcome);
      setProgress(null);
      if (outcome.ok) setList((prev) => (prev ? { ...prev, local: outcome.installed ?? prev.local } : prev));
    } catch (error) {
      setResult({
        ok: false,
        version: effective,
        installed: null,
        restartRequired: true,
        error: error instanceof Error ? error.message : String(error),
      });
      setProgress(null);
    } finally {
      setBusy(false);
    }
  }, [api, effective, t]);

  const actionLabel = busy
    ? t("settings.core.picker.installing")
    : !current || !effective || direction === 0
      ? t("settings.core.picker.already")
      : direction > 0
        ? t("settings.core.picker.upgrade", { version: effective })
        : t("settings.core.picker.downgrade", { version: effective });

  /**
   * 打包版同样能换核心：`agent-host/pi-core/` 是独立目录（host.mjs 只 external 引用它），
   * 安装 = 下载 pi-core-<ver>.tgz → 校验 meta → 把该目录换成指向新版本的链接 → 重启生效。
   * 「回到内置核心」= 删链接、恢复随安装包的那份，随时可退。
   */
  const [revertNote, setRevertNote] = useState<string | null>(null);
  const revertToBuiltin = useCallback(async () => {
    if (!api) return;
    setRevertNote(null);
    try {
      const outcome = await api.revert();
      setRevertNote(
        outcome.ok ? t("settings.core.picker.reverted") : (outcome.error ?? t("settings.core.picker.revertFailed")),
      );
    } catch (error) {
      setRevertNote(error instanceof Error ? error.message : String(error));
    }
  }, [api, t]);
  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex flex-wrap items-center gap-2 rounded-xl border border-divider bg-[var(--bg-panel)] p-2">
        <div className="relative">
          <select
            aria-label={t("settings.core.picker.selectLabel")}
            className="h-7 min-w-[132px] appearance-none rounded-md border border-divider bg-[var(--bg-elevated)] pl-2.5 pr-7 text-[12px] font-medium text-[var(--text)] outline-none transition-colors hover:border-[var(--text-dim)] focus:border-[var(--accent)] disabled:cursor-not-allowed disabled:opacity-50"
            value={effective}
            disabled={busy || versions.length === 0}
            onChange={(event) => {
              setTarget(event.target.value);
              setResult(null);
            }}
          >
            {versions.length === 0 && (
              <option value="">{current ?? t("settings.core.picker.reading")}</option>
            )}
            {versions.map((version) => (
              <option key={version} value={version}>
                {version}
                {version === current ? t("settings.core.picker.currentTag") : ""}
                {version === latest ? t("settings.core.picker.latestTag") : ""}
                {isPrerelease(version) ? t("settings.core.picker.prereleaseTag") : ""}
              </option>
            ))}
          </select>
          <ChevronDown
            size={12}
            strokeWidth={2}
            aria-hidden="true"
            className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-[var(--text-dim)]"
          />
        </div>

        <SettingsButton
          variant={direction > 0 ? "primary" : "ghost"}
          onClick={() => void install()}
          disabled={!api || busy || direction === 0}
          title={api ? actionLabel : t("settings.core.picker.noApiTitle")}
        >
          {direction > 0 ? (
            <ArrowUpCircle size={12} strokeWidth={2} aria-hidden="true" />
          ) : direction < 0 ? (
            <ArrowDownCircle size={12} strokeWidth={2} aria-hidden="true" />
          ) : (
            <RotateCcw size={12} strokeWidth={2} aria-hidden="true" />
          )}
          {actionLabel}
        </SettingsButton>

        <SettingsButton onClick={() => void recheck()} disabled={checking || busy}>
          {checking ? t("settings.core.checking") : t("settings.core.picker.refresh")}
        </SettingsButton>

        {packaged && (
          <SettingsButton onClick={() => void revertToBuiltin()} disabled={!api || busy}>
            {t("settings.core.picker.revert")}
          </SettingsButton>
        )}

        <label className="ml-auto flex cursor-pointer items-center gap-1.5 text-[11.5px] select-none text-[var(--text-muted)]">
          <input
            type="checkbox"
            className="h-3.5 w-3.5 accent-[var(--accent)]"
            checked={showPrerelease}
            disabled={busy}
            onChange={(event) => setShowPrerelease(event.target.checked)}
          />
          {t("settings.core.picker.showPrerelease")}
        </label>
      </div>

      {packaged && (
        <p className="text-[11px] leading-4 text-ink-faint">{t("settings.core.packaged.hotHint")}</p>
      )}
      {revertNote && <p className="text-[11px] leading-4 text-ink-faint">{revertNote}</p>}

      {busy && (
        <p className="text-[11px] text-ink-muted">
          {t("settings.core.picker.progress", {
            progress: progress ?? t("settings.core.picker.preparing"),
          })}
        </p>
      )}

      {result?.ok && (
        <p className="flex items-center gap-1.5 text-[11px] text-[#2563EB]">
          {t("settings.core.picker.installed", {
            version: result.installed ?? result.version,
          })}
          <button
            type="button"
            onClick={() => void api?.relaunch()}
            className="rounded-md border border-[#C9D9F2] bg-white px-2 py-0.5 text-[11px] text-[#2563EB] hover:bg-[#E8EFFB]"
          >
            {t("settings.core.picker.restartNow")}
          </button>
        </p>
      )}

      {result && !result.ok && (
        <p className="flex items-start gap-1 text-[11px] leading-4 text-[#B42318]">
          <AlertTriangle size={12} strokeWidth={2} aria-hidden="true" className="mt-0.5 shrink-0" />
          <span>
            {result.error}
            {result.log ? `｜npm: ${result.log.split(/\r?\n/).filter(Boolean).slice(-1)[0]?.slice(0, 160)}` : ""}
          </span>
        </p>
      )}

      {/* 没 npm / 目录只读 / 网络不通时，一键切换装不上 → 直接给完整安装包出口 */}
      {(result?.releaseUrl && !result.ok) ? (
        <p className="text-[11px] leading-4 text-ink-faint">
          {t("settings.core.picker.alternative")}
          <a
            href={result.releaseUrl}
            target="_blank"
            rel="noreferrer"
            className="text-[#2563EB] underline decoration-dotted underline-offset-2 hover:text-[#1D4ED8]"
          >
            {t("settings.core.picker.downloadRelease")}
          </a>
          {t("settings.core.picker.alternativeTail")}
        </p>
      ) : null}

      {direction < 0 && !busy && (
        <p className="text-[11px] leading-4 text-ink-faint">
          {t("settings.core.picker.downgradeWarning")}
        </p>
      )}

    </div>
  );
}
