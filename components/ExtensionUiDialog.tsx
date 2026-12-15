"use client";

import { useI18n } from "./I18nProvider";

import React, { useEffect, useMemo, useRef, useState } from "react";
import { Pencil } from "lucide-react";
import type { ExtensionUiRequestEvent } from "@/hooks/agent-session/agent-events-manager";

export type ExtensionUiResponsePayload = {
  id: string;
  confirmed?: boolean;
  value?: string;
  cancelled?: boolean;
};

interface Props {
  request: ExtensionUiRequestEvent | null;
  onRespond: (payload: ExtensionUiResponsePayload) => void;
}

/** 选项里的「推荐」后缀（见 agent-host/desktop-ask-extension.ts）：画成高亮条 + 徽标。 */
const RECOMMENDED = /[（(]\s*(推荐|recommended)\s*[)）]/i;

function splitRecommended(option: string): { label: string; recommended: boolean } {
  const matched = RECOMMENDED.test(option);
  return { label: matched ? option.replace(RECOMMENDED, "").trim() : option, recommended: matched };
}

type ParsedOption = {
  label: string;
  description: string;
  recommended: boolean;
  custom: boolean;
  value: string;
};

/**
 * 「自己输入」项：模型常写成 "✏️ 自己输入…" / "Other"。识别出来换成统一图标，
 * 并展开输入框（选中后收键盘输入），不让一枚 emoji 决定观感。
 */
const CUSTOM_LABEL = /^(?:[\u270F\u270E\uD83D\uDCDD]\uFE0F?\s*)?(自己输入|自定义输入|自定义|其他|other|type something)[\s.…。]*$/i;

/**
 * 桥接（ctx.ui.select）只能传字符串数组：选项写成「标签\n说明」，第二行起是说明文字。
 * 说明与标签分开排版（T3 的选项行），answers 回传原串，由扩展映射回干净标签。
 */
function parseOption(raw: string): ParsedOption {
  const [first, ...rest] = raw.split("\n");
  const { label, recommended } = splitRecommended(first.trim());
  const custom = CUSTOM_LABEL.test(label);
  return {
    label: custom ? label.replace(/^[\u270F\u270E\uD83D\uDCDD]\uFE0F?\s*/u, "").trim() : label,
    description: rest.join("\n").trim(),
    recommended,
    custom,
    value: raw,
  };
}

/** 焦点在可编辑元素里时，裸数字/方向键属于输入，不能当快捷键用。 */
function isEditableTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el) return false;
  return el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable === true;
}

const BTN_SECONDARY =
  "inline-flex h-8 items-center rounded-lg border border-border px-3 text-[12px] leading-none text-ink-soft transition-colors hover:bg-bg-subtle hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40";
const BTN_PRIMARY =
  "inline-flex h-8 items-center rounded-lg bg-accent px-3.5 text-[12px] font-semibold leading-none text-[var(--accent-contrast,#fff)] transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-50";

/**
 * select 的选项列表：整行可点（不是一串小按钮），左侧单选圆点、中间标签 + 一行说明、
 * 右侧数字徽标。1–9 直选（焦点在输入框里要 Alt+数字，免得打字误触）、
 * 方向键 + Enter、Esc 跳过 —— 长列表也不用找鼠标。
 */
function SelectOptions({
  options,
  onPick,
}: {
  options: string[];
  onPick: (value: string) => void;
}) {
  const { t } = useI18n();
  const items = useMemo(() => options.map(parseOption), [options]);
  const [active, setActive] = useState(0);
  const [customOpen, setCustomOpen] = useState(false);
  const [customText, setCustomText] = useState("");
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const digit = /^[1-9]$/.exec(event.key);
      if (digit) {
        if (isEditableTarget(event.target) && !event.altKey) return;
        const item = items[Number(digit[0]) - 1];
        if (item !== undefined) {
          event.preventDefault();
          onPick(item.value);
        }
        return;
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        if (isEditableTarget(event.target) || items.length === 0) return;
        event.preventDefault();
        setActive((index) => {
          const next = (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
          listRef.current?.querySelector<HTMLElement>(`[data-option-index="${next}"]`)?.focus();
          return next;
        });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [items, onPick]);

  return (
    <div ref={listRef} role="listbox" className="flex flex-col gap-0.5">
      {items.map((item, index) => {
        const focused = index === active;
        return (
          <button
            key={item.value + index}
            type="button"
            role="option"
            aria-selected={focused}
            data-option-index={index}
            data-recommended={item.recommended ? "true" : undefined}
            onMouseEnter={() => setActive(index)}
            onFocus={() => setActive(index)}
            onClick={() => (item.custom ? setCustomOpen(true) : onPick(item.value))}
            aria-expanded={item.custom ? customOpen : undefined}
            className={`group flex w-full items-start gap-2.5 rounded-xl px-2 py-1.5 text-left outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-accent/40 ${
              item.recommended ? "bg-accent/[0.05]" : focused ? "bg-bg-subtle/70" : "hover:bg-bg-subtle/50"
            }`}
          >
            {item.custom ? (
              <span
                aria-hidden="true"
                className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border transition-colors ${
                  customOpen ? "border-accent bg-accent/[0.08] text-accent-strong" : "border-border text-ink-faint"
                }`}
              >
                <Pencil size={9} strokeWidth={2.2} />
              </span>
            ) : (
              <span
                aria-hidden="true"
                className={`mt-[3px] flex h-4 w-4 shrink-0 items-center justify-center rounded-full border transition-colors ${
                  focused ? "border-accent" : "border-border"
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full bg-accent transition-opacity ${
                    focused ? "opacity-100" : "opacity-0"
                  }`}
                />
              </span>
            )}
            <span className="min-w-0 flex-1">
              <span className="block text-[13px] font-medium leading-[1.45] text-ink">{item.label}</span>
              {item.description && (
                <span className="mt-0.5 block text-[12px] leading-[1.5] text-ink-soft">{item.description}</span>
              )}
            </span>
            {item.recommended && (
              <span className="mt-0.5 shrink-0 rounded-full bg-accent/10 px-1.5 py-0.5 text-[10.5px] font-semibold leading-none text-accent-strong">
                推荐
              </span>
            )}
            <kbd className="mt-0.5 shrink-0 rounded border border-border px-1 font-mono text-[10.5px] leading-4 text-ink-faint">
              {index + 1}
            </kbd>
          </button>
        );
      })}
      {customOpen && (
        <div className="mt-1 flex items-center gap-1.5 rounded-xl border border-border bg-white p-1.5">
          <input
            autoFocus
            value={customText}
            onChange={(event) => setCustomText(event.target.value)}
            placeholder={t("dialog.customAnswer")}
            onKeyDown={(event) => {
              if (event.key !== "Enter") return;
              const value = customText.trim();
              if (!value) return;
              event.preventDefault();
              onPick(value);
            }}
            className="h-8 min-w-0 flex-1 rounded-lg bg-transparent px-2 text-[13px] text-ink outline-none placeholder:text-ink-faint"
          />
          <button
            type="button"
            disabled={!customText.trim()}
            onClick={() => onPick(customText.trim())}
            className={`inline-flex h-7 shrink-0 items-center rounded-lg bg-accent px-2.5 text-[12px] font-semibold leading-none text-[var(--accent-contrast,#fff)] transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-40`}
          >
            {t("dialog.ok")}
          </button>
        </div>
      )}
    </div>
  );
}

export function ExtensionUiDialog({ request, onRespond }: Props) {
  const { t } = useI18n();
  const [text, setText] = useState("");

  useEffect(() => {
    if (!request) {
      setText("");
      return;
    }
    setText(request.prefill ?? "");
  }, [request]);

  const close = (payload: ExtensionUiResponsePayload) => onRespond(payload);

  // Esc 跳过：select 之外也一样（键盘用户不必找鼠标）。
  useEffect(() => {
    if (!request) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      close({ id: request.id, cancelled: true });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // close 由 props 派生，request.id 变化才是真正的重订阅条件。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request?.id]);

  if (!request) return null;

  // ask_user 走内联面板：挂在输入框上方，不遮罩、不抢焦点（T3 的做法）——
  // 边看上文边选，不用先关掉一层蒙板再回到对话。
  if (request.method === "select") {
    return (
      <div className="ui-ask-panel flex w-full flex-col gap-1 self-center rounded-2xl border border-black/[0.06] bg-white/95 p-2.5 shadow-[0_2px_12px_rgba(17,17,17,0.06)] backdrop-blur-sm">
        <div className="flex items-start gap-2">
          <p className="min-w-0 flex-1 whitespace-pre-wrap px-1 pt-0.5 text-[13px] font-medium leading-[1.5] text-ink">
            {request.title}
          </p>
          <button
            type="button"
            onClick={() => close({ id: request.id, cancelled: true })}
            title={`${t("dialog.skip")} · Esc`}
            className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11px] text-ink-faint transition-colors hover:bg-bg-subtle hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
          >
            {t("dialog.skip")}
            <kbd className="rounded border border-border px-1 font-mono text-[10px] leading-4">Esc</kbd>
          </button>
        </div>
        <SelectOptions
          options={request.options ?? []}
          onPick={(value) => close({ id: request.id, value })}
        />
      </div>
    );
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={request.title}
      className="ui-dialog-backdrop fixed inset-0 z-[1000] flex items-center justify-center bg-black/45 p-4 backdrop-blur-[2px]"
      onClick={() => close({ id: request.id, cancelled: true })}
    >
      <div
        className="t-modal is-open ui-dialog-surface flex w-[min(460px,100%)] flex-col gap-3 rounded-2xl border border-border bg-white p-4 shadow-[0_16px_48px_rgba(17,17,17,0.18)]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="text-[13.5px] font-semibold leading-5 text-ink">{request.title}</div>
        {request.method === "confirm" && (
          <p className="whitespace-pre-wrap text-[12.5px] leading-[1.55] text-ink-soft">{request.message}</p>
        )}
        {(request.method === "input" || request.method === "editor") &&
          (request.method === "editor" ? (
            <textarea
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder={request.placeholder ?? ""}
              rows={8}
              className="w-full resize-y rounded-lg border border-border bg-white px-2.5 py-2 text-[12.5px] leading-[1.55] text-ink outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
            />
          ) : (
            <input
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder={request.placeholder ?? ""}
              className="h-9 w-full rounded-lg border border-border bg-white px-2.5 text-[12.5px] text-ink outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
            />
          ))}
        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={() => close({ id: request.id, cancelled: true })}
            className={BTN_SECONDARY}
          >
            {t("common.cancel")}
          </button>
          {request.method === "confirm" && (
            <>
              <button
                type="button"
                onClick={() => close({ id: request.id, confirmed: false })}
                className={BTN_SECONDARY}
              >
                {t("dialog.deny")}
              </button>
              <button
                type="button"
                onClick={() => close({ id: request.id, confirmed: true })}
                className={BTN_PRIMARY}
              >
                {t("dialog.allow")}
              </button>
            </>
          )}
          {(request.method === "input" || request.method === "editor") && (
            <button
              type="button"
              onClick={() => close({ id: request.id, value: text })}
              className={BTN_PRIMARY}
            >
              {t("dialog.ok")}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

export default ExtensionUiDialog;
