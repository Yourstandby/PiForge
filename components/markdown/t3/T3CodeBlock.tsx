"use client";

import { Check, Copy, Play, WrapText } from "lucide-react";
import { useState } from "react";

import { useI18n } from "@/components/I18nProvider";

/**
 * 移植自 t3code `apps/web/src/components/chat/MarkdownCodeBlock.tsx` 的外壳（MIT License,
 * Copyright (c) 2026 T3 Tools Inc.）。
 *
 * 只保留外壳与交互，去掉的部分：
 * - `SuspenseShikiCodeBlock` / `incrementalHighlighting` / `lruCache`：t3 用 shiki + @pierre/diffs
 *   做高亮，换内核会波及 diff 面板，先不搬；
 * - `PierreEntryIcon` / `SharedTooltipTrigger` / `Button`：t3 的 ui 组件与图标体系，
 *   这里用 PiForge 自己的按钮与 lucide 图标；
 * - `useClientSettings`：默认换行状态改由 `defaultWordWrap` 传入。
 *
 * 保留的行为都照原样：「可选换行」是每个代码块各自的状态，默认值来自设置；
 * 复制去掉尾部换行，避免粘出多一个空行；「在终端运行」只在 shell 类语言、
 * 非流式、命令已结束且不含控制字符时出现。
 */
const SHELL_LANGUAGE = /^(?:sh|bash|zsh|fish|shell|powershell|pwsh)$/;
const CONTROL_CHAR = /[\p{Cc}\p{Cf}]/u;

export interface T3CodeBlockProps {
  code: string;
  language: string;
  /** 围栏上的标题（```ts title=a.ts```）；有标题时代替语言标签显示。 */
  fenceTitle?: string | null;
  /** 设置里的默认换行状态。 */
  defaultWordWrap?: boolean;
  /** 正在流式输出：此时不给「运行」入口，命令可能还没写完。 */
  isStreaming?: boolean;
  onInsertCode?: ((code: string, language?: string) => void) | undefined;
  onApply?: ((code: string, language?: string) => void) | undefined;
  applyTargetName?: string | null;
  /** 提供给宿主后才会出现「在终端运行」。 */
  onRunShellCommand?: ((command: string) => void) | undefined;
}

export function T3CodeBlock({
  code,
  language,
  fenceTitle = null,
  defaultWordWrap = false,
  isStreaming = false,
  onInsertCode,
  onApply,
  applyTargetName = null,
  onRunShellCommand,
}: T3CodeBlockProps) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const [wrapOverride, setWrapOverride] = useState<boolean | null>(null);
  const wrapped = wrapOverride ?? defaultWordWrap;
  const label = fenceTitle ?? (language || "text");

  const command = code.trim();
  const canRun =
    onRunShellCommand !== undefined &&
    !isStreaming &&
    SHELL_LANGUAGE.test(language) &&
    code.endsWith("\n") &&
    command.length > 0 &&
    !command.endsWith("\\") &&
    !CONTROL_CHAR.test(code.slice(0, -1));

  const copy = async () => {
    try {
      // 尾部换行去掉：粘到终端或文件里不该多一个空行。
      await navigator.clipboard.writeText(code.endsWith("\n") ? code.slice(0, -1) : code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    } catch {
      /* 剪贴板不可用（无权限 / 非安全上下文） */
    }
  };

  const actionClass =
    "flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-ink-faint transition-colors hover:bg-[#E8EFFB] hover:text-accent-strong";

  return (
    <div
      dir="ltr"
      className="mb-3 overflow-hidden rounded-lg border border-[#E3E8F2] bg-[#F5F8FD]"
      data-language={language}
      data-wrap={wrapped ? "true" : "false"}
    >
      <div className="flex items-center justify-between gap-2 border-b border-[#E3E8F2] px-3 py-1 select-none">
        <span className="truncate font-mono text-[10px] tracking-wider text-ink-faint uppercase" title={label}>
          {label}
        </span>
        <span className="flex items-center gap-0.5" role="toolbar" aria-label={t("markdown.code.actions")}>
          <button
            type="button"
            aria-pressed={wrapped}
            aria-label={wrapped ? t("markdown.code.unwrap") : t("markdown.code.wrap")}
            title={wrapped ? t("markdown.code.unwrap") : t("markdown.code.wrap")}
            onClick={() => setWrapOverride(!wrapped)}
            className={`${actionClass} ${wrapped ? "bg-[#E8EFFB] text-accent-strong" : ""}`}
          >
            <WrapText size={11} strokeWidth={1.9} />
          </button>
          {canRun ? (
            <button
              type="button"
              aria-label={t("markdown.code.run")}
              title={t("markdown.code.run")}
              onClick={() => onRunShellCommand?.(command)}
              className={actionClass}
            >
              <Play size={11} strokeWidth={1.9} />
            </button>
          ) : null}
          {onApply ? (
            <button
              type="button"
              aria-label={applyTargetName ? t("transcript.applyTo", { name: applyTargetName }) : t("transcript.applyCode")}
              title={applyTargetName ? t("transcript.applyTo", { name: applyTargetName }) : t("transcript.applyCodeHint")}
              onClick={() => onApply(code, language || undefined)}
              className={actionClass}
            >
              {t("transcript.apply")}
            </button>
          ) : null}
          <button
            type="button"
            aria-label={copied ? t("transcript.copiedCode") : t("transcript.copyCode")}
            title={copied ? t("transcript.copiedCode") : t("transcript.copyCode")}
            onClick={() => void copy()}
            className={actionClass}
          >
            {copied ? <Check size={11} strokeWidth={2.4} /> : <Copy size={11} strokeWidth={1.9} />}
          </button>
        </span>
      </div>
      <pre
        className={`overflow-x-auto p-3 text-[12.5px] leading-6 ${wrapped ? "whitespace-pre-wrap break-words" : ""}`}
      >
        <code className="font-mono">{code}</code>
      </pre>
      {onInsertCode ? (
        <div className="flex justify-end border-t border-[#E3E8F2] px-2 py-1">
          <button
            type="button"
            onClick={() => onInsertCode(code, language)}
            className={actionClass}
          >
            {t("transcript.insertToInput")}
          </button>
        </div>
      ) : null}
    </div>
  );
}
