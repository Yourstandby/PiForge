"use client";

/**
 * 「需要你拍板」的选项框：直接把候选答案摆成按钮，点一下就走。
 *
 * 只做一件事 —— 免得人为了回一句「用 fleet」去输入框把同一句话再打一遍。
 * 决定之后框不消失，原地变一行「已选：…」：和人审门、招募卡的 approved / rejected
 * 是同一套语气，点过什么回头还看得见，也不会因为父层状态没回来就闪回成待选。
 */
import { useState } from "react";
import type { DecisionChoice } from "@/lib/collab/decision";
import { useI18n } from "../I18nProvider";

export function DecisionPrompt({
  question,
  choices,
  decided = null,
  error = null,
  onDecide,
}: {
  /** 提问原文：按钮之外还得看得见「我在答什么」。 */
  question?: string;
  choices: readonly DecisionChoice[];
  /** 父层记着的答案：传了就只显示结论，不再给按钮。 */
  decided?: string | null;
  error?: string | null;
  onDecide: (choice: DecisionChoice) => void | Promise<void>;
}) {
  const { t } = useI18n();
  const [local, setLocal] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [drafting, setDrafting] = useState(false);
  const [draft, setDraft] = useState("");
  const [failure, setFailure] = useState<string | null>(null);

  const chosen = decided ?? local;

  const pick = async (choice: DecisionChoice) => {
    const label = choice.label.trim();
    if (label.length === 0 || sending || chosen) return;
    setSending(true);
    setFailure(null);
    try {
      await onDecide({ ...choice, label });
      setLocal(label);
      setDrafting(false);
    } catch (cause) {
      setFailure(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSending(false);
    }
  };

  return (
    <section
      className="mt-2 rounded-[10px] border border-[#C7CBF5] bg-[#F7F8FE] px-2.5 py-2"
      aria-label={t("collab.decision.title")}
    >
      <div className="flex items-center gap-1 text-[11px] font-medium tracking-wide text-[#4F46E5]">
        <span aria-hidden="true">◇</span>
        <span>{t("collab.decision.title")}</span>
      </div>
      {question && (
        <p className="mt-1 whitespace-pre-wrap break-words text-[11px] leading-[1.55] text-[#4B5563]">{question}</p>
      )}
      {chosen ? (
        <p className="mt-1.5 text-[11px] leading-4 text-[#047857]" role="status">
          {t("collab.decision.chosen", { label: chosen })}
        </p>
      ) : (
        <>
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {choices.map((choice) => (
              <button
                key={choice.id}
                type="button"
                disabled={sending}
                onClick={() => void pick(choice)}
                title={choice.label}
                className="max-w-full truncate rounded-[7px] border border-[#C7CBF5] bg-white px-2 py-1 text-left text-[11px] leading-4 text-[#3F3F92] transition-colors hover:bg-[#EEF0FE] disabled:opacity-50"
              >
                {choice.label}
              </button>
            ))}
            <button
              type="button"
              aria-expanded={drafting}
              onClick={() => setDrafting((value) => !value)}
              className="rounded-[7px] px-2 py-1 text-[11px] leading-4 text-[#6B7280] transition-colors hover:bg-[#EEF0FE] hover:text-[#374151]"
            >
              {t("collab.decision.custom")}
            </button>
          </div>
          {drafting && (
            <div className="mt-1.5 flex items-end gap-1.5">
              <textarea
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.shiftKey) {
                    event.preventDefault();
                    void pick({ id: "custom", label: draft });
                  }
                }}
                rows={2}
                placeholder={t("collab.decision.customHint")}
                aria-label={t("collab.decision.customHint")}
                className="min-h-8 flex-1 resize-y rounded-[7px] border border-[#D9DDF2] bg-white px-2 py-1 text-[11px] leading-4 text-[#374151] outline-none focus:border-[#8A90E8]"
              />
              <button
                type="button"
                disabled={sending || draft.trim().length === 0}
                onClick={() => void pick({ id: "custom", label: draft })}
                className="rounded-[7px] bg-[#4F46E5] px-2.5 py-1 text-[11px] leading-4 text-white transition-colors hover:bg-[#4338CA] disabled:opacity-40"
              >
                {sending ? t("collab.decision.sending") : t("collab.decision.send")}
              </button>
            </div>
          )}
        </>
      )}
      {(failure ?? error) && (
        <p className="mt-1 text-[11px] leading-4 text-[#B42318]" role="alert">
          {failure ?? error}
        </p>
      )}
    </section>
  );
}
