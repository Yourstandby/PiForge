"use client";

/**
 * 左栏：协作流水。
 *
 * 黑板记录和工具调用合成一条时间线 —— 看的人关心的是"这件事什么时候发生"，
 * 不是"它属于哪个接口"。同一作者 2 分钟内的连续行并成一组，只画一个头像。
 */
import { useEffect, useRef } from "react";
import type { BoardKind, BoardRole } from "@contract/domains/board";
import type { TranslationKey } from "@/lib/i18n";
import {
  BOARD_KIND_COLOR,
  avatarForId,
  type CollabStreamItem,
  type StreamGroup,
} from "@/lib/collab/model";
import { useI18n } from "../I18nProvider";
import { AgentAvatar } from "./AgentAvatar";

const ROLE_KEY: Record<BoardRole, TranslationKey> = {
  parent: "collab.role.parent",
  subagent: "collab.role.subagent",
  fleet: "collab.role.fleet",
  worker: "collab.role.worker",
  remote: "collab.role.remote",
  user: "collab.role.user",
};

const KIND_KEY: Record<BoardKind, TranslationKey> = {
  note: "collab.kind.note",
  claim: "collab.kind.claim",
  question: "collab.kind.question",
  answer: "collab.kind.answer",
  artifact: "collab.kind.artifact",
  task: "collab.kind.task",
  grant: "collab.kind.grant",
};

const TONE_COLOR = { ok: "#15803D", fail: "#B42318", running: "#1D4ED8", info: "#6B7280" } as const;
const TONE_MARK = { ok: "✓", fail: "✕", running: "◐", info: "·" } as const;

/** 记录行类 kind：与正文答复分开排版（对齐 PiForge_UI/App.jsx:856 RecordLine）。 */
const RECORD_KINDS: ReadonlySet<BoardKind> = new Set(["claim", "task", "artifact", "grant"]);

/** note 是语气块，不是正文行（对齐 App.jsx:2583-2585 .note 及其 tone 变体）。 */
const NOTE_TONE = {
  info: { background: "#F4F5F7", color: "#3F4757" },
  ok: { background: "#EDF7F0", color: "#14663A", border: "1px solid #D8ECDF" },
  blocked: { background: "#FDF3E7", color: "#8A4008", border: "1px solid #F3DFC6" },
} as const;

function clock(at: number): string {
  const date = new Date(at);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function ItemLine({ item }: { item: CollabStreamItem }) {
  const { t } = useI18n();
  if (item.kind === "tool") {
    return (
      <p className="mt-0.5 flex items-baseline gap-1.5 font-mono text-[11px] leading-[1.7] text-[#3F4757]">
        <span className="shrink-0" style={{ color: TONE_COLOR[item.tone] }}>
          {TONE_MARK[item.tone]}
        </span>
        <span className="shrink-0 text-[#0F1729]">{item.text}</span>
        {item.detail && <span className="min-w-0 truncate text-[#8A93A3]">{item.detail}</span>}
      </p>
    );
  }
  const kind = item.boardKind ?? "note";
  // 正文答复与设计稿对齐（App.jsx:2519 .msg-text：12.6px / 1.68 / #3F4757），
  // 不再在正文前内联 kind 徽章 —— 设计稿里正文行是干净的一段话。
  const noteTone = item.tone === "ok" ? NOTE_TONE.ok : item.tone === "fail" ? NOTE_TONE.blocked : NOTE_TONE.info;
  return (
    <div className="mt-1 first:mt-0.5">
      {kind === "note" ? (
        <p className="break-words rounded-[7px] px-[9px] py-1.5 text-[11.5px] leading-[1.6]" style={noteTone}>
          {item.text}
        </p>
      ) : RECORD_KINDS.has(kind) ? (
        <p className="flex items-baseline gap-1.5 break-words font-mono text-[9.5px] leading-[1.5]">
          <span className="shrink-0 uppercase tracking-wide" style={{ color: BOARD_KIND_COLOR[kind] }}>
            {t(KIND_KEY[kind])}
          </span>
          <span className="min-w-0 text-[#5A6272]">{item.text}</span>
        </p>
      ) : (
        <p className="break-words text-[12.6px] leading-[1.68] text-[#3F4757]">{item.text}</p>
      )}
      {item.refs && item.refs.length > 0 && (
        <ul className="mt-0.5 flex flex-wrap gap-1">
          {item.refs.slice(0, 4).map((ref) => (
            <li
              key={ref}
              className="max-w-full truncate rounded border border-[#E8EAEE] bg-[#F7F8FA] px-1 font-mono text-[9px] leading-4 text-[#6B7280]"
            >
              {ref}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function CollabStream({
  groups,
  follow,
  onToggleFollow,
  error,
  onSelectAgent,
}: {
  groups: readonly StreamGroup[];
  follow: boolean;
  onToggleFollow: () => void;
  error: string | null;
  onSelectAgent: (agentId: string) => void;
}) {
  const { t } = useI18n();
  const scrollRef = useRef<HTMLDivElement | null>(null);

  // 同一组里又来了新行时 length 不变，所以要盯最后一组的 items 数。
  const lastCount = groups[groups.length - 1]?.items.length ?? 0;
  useEffect(() => {
    const node = scrollRef.current;
    if (!node || !follow) return;
    node.scrollTop = node.scrollHeight;
  }, [groups.length, lastCount, follow]);

  return (
    <section className="flex h-full min-w-0 flex-col">
      <header className="flex h-9 shrink-0 items-center gap-2 border-b border-[#E8EAEE] px-3">
        <h2 className="text-[11px] font-medium text-[#374151]">{t("collab.stream")}</h2>
        <span className="font-mono text-[9px] text-[#9AA3B0]">{groups.length}</span>
        {error && (
          <span className="ml-1 min-w-0 truncate text-[10px] text-[#B45309]">
            {error === "channel" ? t("collab.channelLost") : t("collab.error", { error })}
          </span>
        )}
        <button
          type="button"
          onClick={onToggleFollow}
          aria-pressed={follow}
          title={t("collab.followHint")}
          className={`ml-auto h-5 shrink-0 rounded-[6px] px-1.5 text-[10px] leading-none transition-colors ${
            follow
              ? "bg-[#EEF0FE] text-[#4F46E5]"
              : "text-[#8A93A3] hover:bg-[#F2F3F6] hover:text-[#4B5563]"
          }`}
        >
          {follow ? t("collab.followOn") : t("collab.followOff")}
        </button>
      </header>

      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto px-3 py-2">
        {groups.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-1 px-4 text-center">
            <p className="text-[12px] font-medium text-[#5A6272]">{t("collab.emptyStream")}</p>
            <p className="text-[11px] leading-5 text-[#9AA3B0]">{t("collab.emptyStreamHint")}</p>
          </div>
        ) : (
          <ul className="space-y-2.5">
            {groups.map((group) => (
              <li key={group.key} className="flex gap-2">
                <AgentAvatar id={group.authorId} avatar={avatarForId(group.authorId)} status="idle" size={20} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => onSelectAgent(group.authorId)}
                      className="max-w-[45%] truncate text-[11px] font-medium text-[#374151] hover:text-[#4F46E5] hover:underline"
                    >
                      {group.authorName}
                    </button>
                    <span className="shrink-0 rounded-[4px] bg-[#F2F3F6] px-1 font-mono text-[9px] leading-4 text-[#6B7280]">
                      {t(ROLE_KEY[group.role])}
                    </span>
                    <span className="ml-auto shrink-0 tabular-nums font-mono text-[9px] text-[#9AA3B0]">
                      {clock(group.at)}
                    </span>
                  </div>
                  {group.items.map((item) => (
                    <ItemLine key={item.id} item={item} />
                  ))}
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
