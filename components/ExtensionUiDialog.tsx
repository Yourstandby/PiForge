"use client";

import { useI18n } from "./I18nProvider";

import React, { useEffect, useRef, useState } from "react";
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

const BTN_SECONDARY =
  "inline-flex h-8 items-center rounded-lg border border-border px-3 text-[12px] leading-none text-ink-soft transition-colors hover:bg-bg-subtle hover:text-ink";
const BTN_PRIMARY =
  "inline-flex h-8 items-center rounded-lg bg-accent px-3.5 text-[12px] font-semibold leading-none text-[var(--accent-contrast,#fff)] transition-opacity hover:opacity-90 disabled:opacity-50";

/**
 * select 的选项列表：整行可点（不是一串小按钮），数字键 1–9 直选、方向键 + Enter、
 * Esc 取消 —— 长列表也不用找鼠标。
 */
function SelectOptions({
  options,
  onPick,
}: {
  options: string[];
  onPick: (value: string) => void;
}) {
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const digit = /^[1-9]$/.exec(event.key);
      if (digit) {
        const picked = options[Number(digit[0]) - 1];
        if (picked !== undefined) {
          event.preventDefault();
          onPick(picked);
        }
        return;
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        setActive((index) => {
          const next = (index + (event.key === "ArrowDown" ? 1 : -1) + options.length) % options.length;
          listRef.current?.querySelector<HTMLElement>(`[data-option-index="${next}"]`)?.focus();
          return next;
        });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [options, onPick]);

  return (
    <div ref={listRef} role="listbox" className="flex max-h-[46vh] flex-col gap-1.5 overflow-y-auto">
      {options.map((option, index) => {
        const { label, recommended } = splitRecommended(option);
        const focused = index === active;
        return (
          <button
            key={option + index}
            type="button"
            role="option"
            aria-selected={focused}
            data-option-index={index}
            data-recommended={recommended ? "true" : undefined}
            onMouseEnter={() => setActive(index)}
            onFocus={() => setActive(index)}
            onClick={() => onPick(option)}
            className={`group flex w-full items-center gap-3 rounded-xl border px-3 py-2.5 text-left transition-all duration-150 ${
              recommended
                ? "border-accent/60 bg-accent/[0.07] hover:bg-accent/[0.12]"
                : "border-border bg-bg-panel hover:border-ink-soft/30 hover:bg-bg-subtle"
            } ${focused ? "ring-2 ring-accent/40" : ""}`}
          >
            <span
              aria-hidden="true"
              className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-md font-mono text-[11px] ${
                recommended ? "bg-accent text-[var(--accent-contrast,#fff)]" : "bg-bg-subtle text-ink-soft"
              }`}
            >
              {index + 1}
            </span>
            <span className="min-w-0 flex-1 text-[12.5px] leading-5 text-ink break-words">{label}</span>
            {recommended && (
              <span className="shrink-0 rounded-full bg-accent/15 px-2 py-[2px] text-[10.5px] font-medium leading-4 text-accent">
                推荐
              </span>
            )}
          </button>
        );
      })}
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

  // Esc 取消：select 之外也一样（原来只有点背景能退出，键盘用户走不掉）。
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

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={request.title}
      className="ui-dialog-backdrop fixed inset-0 z-[1000] flex items-center justify-center bg-black/45 p-4 backdrop-blur-[2px]"
      onClick={() => close({ id: request.id, cancelled: true })}
    >
      <div
        className="t-modal is-open ui-dialog-surface flex w-[min(460px,100%)] flex-col gap-3 rounded-2xl border border-border bg-[var(--material-popover)] p-5 shadow-[0_20px_60px_rgba(0,0,0,0.28)]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="text-[14.5px] font-semibold leading-5 text-ink">{request.title}</div>
        {request.method === "confirm" && (
          <p className="m-0 whitespace-pre-wrap text-[12.5px] leading-5 text-ink-soft">{request.message}</p>
        )}
        {request.method === "select" && (
          <SelectOptions
            options={request.options ?? []}
            onPick={(value) => close({ id: request.id, value })}
          />
        )}
        {(request.method === "input" || request.method === "editor") &&
          (request.method === "editor" ? (
            <textarea
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder={request.placeholder ?? ""}
              rows={8}
              className="w-full resize-y rounded-lg border border-border bg-bg-panel p-2.5 font-mono text-[12px] text-ink outline-none focus:border-accent"
            />
          ) : (
            <input
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder={request.placeholder ?? ""}
              className="w-full rounded-lg border border-border bg-bg-panel px-2.5 py-2 text-[12.5px] text-ink outline-none focus:border-accent"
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
