"use client";

/**
 * 任务分配 / 汇报面板（原型左栏）。
 *
 * 它和主聊天不是一回事：主聊天是「人 ↔ 主 Agent」的对话；这里是**协作流水** ——
 * 人往黑板上派任务，子 Agent / 舰队在同一个板上认领、提问、交产物。所有行都来自
 * 真实黑板（`/api/board`）与子 Agent 的工具调用，输出去处也是黑板本身。
 *
 * 块类型对齐设计稿：note/claim/question/answer/artifact（文本气泡）、tool（工具行）、
 * recruit（派生卡）。
 */
import { useEffect, useRef, useState } from "react";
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

const FILTERS = [
  { id: "all", key: "collab.filter.all" },
  { id: "blocked", key: "collab.filter.blocked" },
  { id: "pending", key: "collab.filter.pending" },
] as const;
type FilterId = (typeof FILTERS)[number]["id"];

function clock(at: number): string {
  const date = new Date(at);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function itemMatches(item: CollabStreamItem, filter: FilterId, blockedAuthors: ReadonlySet<string>): boolean {
  if (filter === "blocked") {
    return item.boardKind === "question" || blockedAuthors.has(item.authorId);
  }
  return true;
}

function Block({ item }: { item: CollabStreamItem }) {
  const { t } = useI18n();
  if (item.kind === "tool") {
    return (
      <div className="flex items-center gap-2 rounded-[8px] border border-[#EDF0F5] bg-white px-2 py-1 font-mono text-[10.5px] leading-5">
        <span className="shrink-0" style={{ color: TONE_COLOR[item.tone] }}>
          {TONE_MARK[item.tone]}
        </span>
        <span className="shrink-0 text-[#0F1729]">{item.text}</span>
        {item.detail && <span className="min-w-0 flex-1 truncate text-[#8A93A3]">{item.detail}</span>}
        <span
          className="ml-auto shrink-0 rounded-[4px] px-1 text-[9px] leading-4"
          style={
            item.tone === "fail"
              ? { color: "#B42318", background: "#FDF3F2" }
              : item.tone === "running"
                ? { color: "#1D4ED8", background: "#EAF0FE" }
                : { color: "#15803D", background: "#E9F6EE" }
          }
        >
          {t(item.tone === "fail" ? "collab.tool.fail" : item.tone === "running" ? "collab.tool.running" : "collab.tool.ok")}
        </span>
      </div>
    );
  }

  if (item.kind === "recruit") {
    return (
      <div className="mt-1 rounded-[9px] border border-dashed border-[#DDE3EC] bg-[#FBFBFD] px-2 py-1.5">
        <p className="flex items-center gap-1.5 text-[11px] text-[#4B5563]">
          <span className="font-mono text-[9px] uppercase tracking-[0.06em] text-[#8A93A3]">recruit</span>
          <span className="min-w-0 truncate font-medium text-[#0F1729]">{item.text}</span>
          {item.detail && <span className="ml-auto shrink-0 font-mono text-[9px] text-[#9AA3B0]">{item.detail}</span>}
        </p>
        {item.tone === "running" && (
          <p className="mt-0.5 text-[10px] text-[#1D4ED8]">{t("collab.tool.running")}</p>
        )}
      </div>
    );
  }

  const kind = item.boardKind ?? "note";
  const user = item.role === "user";
  /* 黑板里带换行的 artifact 当作代码块画：文件名取 refs[0]，语言取扩展名。 */
  if (kind === "artifact" && item.text.includes("\n")) {
    const file = item.refs?.[0] ?? "artifact";
    const lang = (file.split(".").pop() ?? "txt").toUpperCase();
    return (
      <div className="overflow-hidden rounded-[8px] border border-[#EDF0F5] bg-white">
        <div className="flex items-center justify-between gap-2 border-b border-[#F3F5F8] px-2 py-1 font-mono text-[9px] text-[#8A93A3]">
          <span className="min-w-0 truncate">{file}</span>
          <span className="shrink-0">{lang}</span>
        </div>
        <pre className="max-h-56 overflow-auto px-2 py-1 font-mono text-[10.5px] leading-[1.72] text-[#3F4757]">
          {item.text}
        </pre>
      </div>
    );
  }
  return (
    <div className={user ? "rounded-[7px] bg-[#F7F8FE] px-1.5 py-1" : ""}>
      <p className="text-[13px] leading-[1.7] break-words text-[#3F4757]">
        <span
          className="mr-1.5 inline-block rounded-[5px] px-1 align-baseline font-mono text-[9px] uppercase tracking-wide"
          style={{ color: BOARD_KIND_COLOR[kind], background: "rgba(15,23,41,.04)" }}
        >
          {t(KIND_KEY[kind])}
        </span>
        {item.text}
      </p>
      {item.refs && item.refs.length > 0 && (
        <ul className="mt-1 flex flex-wrap gap-1">
          {item.refs.slice(0, 5).map((ref) => (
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

export function TaskThread({
  groups,
  filter,
  onFilterChange,
  onPost,
  posting,
  postError,
  error,
  title,
  summary,
  pending,
  blockedAuthors,
}: {
  groups: readonly StreamGroup[];
  filter: FilterId;
  onFilterChange: (next: FilterId) => void;
  onPost: (text: string, kind: BoardKind) => void;
  posting: boolean;
  postError: string | null;
  error: string | null;
  title?: string;
  summary?: string;
  pending?: readonly { id: string; name: string; task: string }[];
  blockedAuthors?: readonly string[];
}) {
  const { t } = useI18n();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [text, setText] = useState("");
  const [kind, setKind] = useState<BoardKind>("note");

  const blocked = new Set(blockedAuthors ?? []);
  const pendingRows = filter === "pending" ? (pending ?? []) : [];
  const visible = groups
    .map((group) => ({ ...group, items: group.items.filter((item) => itemMatches(item, filter, blocked)) }))
    .filter((group) => group.items.length > 0);
  const lastCount = visible[visible.length - 1]?.items.length ?? 0;

  useEffect(() => {
    const node = scrollRef.current;
    if (!node) return;
    node.scrollTop = node.scrollHeight;
  }, [visible.length, lastCount]);

  const submit = () => {
    const value = text.trim();
    if (!value || posting) return;
    onPost(value, kind);
    setText("");
  };

  return (
    <section className="flex h-full min-w-0 flex-col">
      <header className="flex h-[52px] shrink-0 items-center gap-1.5 border-b border-[#E8EAEE] px-4">
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-[12.5px] font-semibold text-[#0F1729]">{title ?? t("collab.thread")}</h2>
          {summary && <p className="mt-0.5 truncate font-mono text-[9px] text-[#9AA3B0]">{summary}</p>}
        </div>
        <div className="ml-2 flex shrink-0 items-center gap-0.5">
          {FILTERS.map((option) => (
            <button
              key={option.id}
              type="button"
              onClick={() => onFilterChange(option.id)}
              aria-pressed={filter === option.id}
              className={`h-5 rounded-[6px] px-1.5 text-[10px] leading-none transition-colors ${
                filter === option.id
                  ? "bg-[#EEF0FE] text-[#4F46E5]"
                  : "text-[#8A93A3] hover:bg-[#F2F3F6] hover:text-[#4B5563]"
              }`}
            >
              {t(option.key)}
            </button>
          ))}
        </div>
        {error && <span className="ml-auto min-w-0 truncate text-[10px] text-[#B45309]">{error}</span>}
      </header>

      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        {visible.length === 0 && pendingRows.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-1 px-4 text-center">
            <p className="text-[12px] font-medium text-[#5A6272]">{t("collab.emptyStream")}</p>
            <p className="text-[11px] leading-5 text-[#9AA3B0]">{t("collab.emptyStreamHint")}</p>
          </div>
        ) : (
          <ul className="space-y-3">
            {visible.map((group) => (
              <li key={group.key} className="flex gap-2.5">
                <AgentAvatar id={group.authorId} avatar={avatarForId(group.authorId)} status="idle" size={30} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-baseline gap-1.5">
                    <span className="max-w-[45%] truncate text-[12.5px] font-semibold text-[#0F1729]">
                      {group.authorName}
                    </span>
                    <span className="shrink-0 text-[10.5px] text-[#8A93A3]">{t(ROLE_KEY[group.role])}</span>
                    <span className="ml-auto shrink-0 tabular-nums font-mono text-[9px] text-[#9AA3B0]">
                      {clock(group.at)}
                    </span>
                  </div>
                  <div className="mt-1 space-y-1">
                    {group.items.map((item) => (
                      <Block key={item.id} item={item} />
                    ))}
                  </div>
                </div>
              </li>
            ))}
            {pendingRows.map((row) => (
              <li key={row.id} className="rounded-[9px] border border-dashed border-[#DDE3EC] bg-white px-2 py-1.5">
                <p className="flex items-center gap-1.5 text-[11px] text-[#4B5563]">
                  <span className="min-w-0 truncate font-medium text-[#0F1729]">{row.name}</span>
                  <span className="shrink-0 rounded-[4px] bg-[#FDF1E3] px-1 font-mono text-[9px] leading-4 text-[#8A4008]">
                    {t("collab.recruit.pending")}
                  </span>
                </p>
                <p className="mt-0.5 line-clamp-2 text-[10px] leading-4 text-[#8A93A3]">{row.task}</p>
              </li>
            ))}
          </ul>
        )}
      </div>

      <form
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
        className="shrink-0 border-t border-[#E8EAEE] bg-white px-4 py-2.5"
      >
        <div className="rounded-[10px] border border-[#E1E6EE] bg-white px-2 py-1.5 focus-within:border-[#C7CBF5] focus-within:ring-[3px] focus-within:ring-[rgba(79,70,229,.12)]">
          <textarea
            value={text}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                submit();
              }
            }}
            rows={2}
            placeholder={t("collab.composer.placeholder")}
            className="block w-full resize-none bg-transparent text-[12px] leading-[1.6] text-[#1F2937] outline-none placeholder:text-[#9AA3B0]"
          />
          <div className="mt-1 flex items-center gap-1.5">
            <div className="flex items-center gap-0.5">
              {(["note", "claim", "question"] as const).map((option) => (
                <button
                  key={option}
                  type="button"
                  onClick={() => setKind(option)}
                  aria-pressed={kind === option}
                  className={`h-5 rounded-[6px] px-1.5 text-[10px] leading-none transition-colors ${
                    kind === option
                      ? "bg-[#F2F3F6] font-medium text-[#374151]"
                      : "text-[#9AA3B0] hover:text-[#4B5563]"
                  }`}
                >
                  {t(KIND_KEY[option])}
                </button>
              ))}
            </div>
            {postError && <span className="min-w-0 truncate text-[10px] text-[#B42318]">{postError}</span>}
            <span className="ml-auto hidden font-mono text-[9px] text-[#9AA3B0] lg:inline">
              {t("collab.composer.hint")}
            </span>
            <button
              type="submit"
              disabled={posting || text.trim().length === 0}
              className="h-6 shrink-0 rounded-[7px] bg-[#4F46E5] px-2.5 text-[11px] font-medium text-white transition-colors hover:bg-[#4338CA] disabled:bg-[#C7CBF5]"
            >
              {posting ? t("collab.composer.sending") : t("collab.composer.send")}
            </button>
          </div>
        </div>
      </form>
    </section>
  );
}

export type { FilterId };
