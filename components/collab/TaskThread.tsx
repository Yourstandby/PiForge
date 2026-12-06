"use client";

/**
 * 任务分配 / 汇报面板（设计稿左栏 .chat）。
 *
 * 它和主聊天不是一回事：主聊天是「人 ↔ 主 Agent」的对话；这里是**协作流水** ——
 * 人往黑板上派任务，子 Agent / 舰队在同一个板上认领、提问、交产物。所有行都来自
 * 真实黑板（/api/board）与子 Agent 的工具调用，输出去处也是黑板本身。
 *
 * DOM 与类名对齐设计稿：stream-head / stream / msg / msg-body / msg-blocks /
 * tool / rcruit / note / code / composer。数据仍来自 lib/collab/model.ts。
 */
import { useEffect, useRef, useState } from "react";
import type { BoardKind, BoardRole } from "@contract/domains/board";
import type { TranslationKey } from "@/lib/i18n";
import {
  avatarForId,
  boardItemShape,
  shortRef,
  shortName,
  visibleRefs,
  type CollabStreamItem,
  type StreamGroup,
} from "@/lib/collab/model";
import { termLines, termSummary } from "@/lib/collab/term";
import { useI18n } from "../I18nProvider";
import { LoopApprovalActions } from "./LoopApprovalActions";
import { AgentAvatar } from "./AgentAvatar";
import { ToolGroup } from "./ToolGroup";
import { MarkdownView } from "../MarkdownView";

const ROLE_KEY: Record<BoardRole, TranslationKey> = {
  parent: "collab.role.parent",
  subagent: "collab.role.subagent",
  fleet: "collab.role.fleet",
  worker: "collab.role.worker",
  remote: "collab.role.remote",
  user: "collab.role.user",
};

/** 菜单主区：真正日常会用的三个。 */
const KIND_PRIMARY = ["note", "artifact", "answer"] as const;
/** 次区：认领/提问 基本是 Agent 自己写的；人手动「提问」会直接给 gate 加一笔未决。 */
const KIND_SECONDARY = ["question", "claim"] as const;

/** 每种类型对 gate 的后果 —— 选了就写在输入框顶上，别让人靠猜。 */
const EFFECT_KEY: Partial<Record<BoardKind, TranslationKey>> = {
  note: "collab.composer.effect.note",
  claim: "collab.composer.effect.claim",
  question: "collab.composer.effect.question",
  answer: "collab.composer.effect.answer",
  artifact: "collab.composer.effect.artifact",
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

const TONE_MARK = { ok: "✓", fail: "✕", running: "◐", info: "·" } as const;

const FILTERS = [
  { id: "all", key: "collab.filter.all" },
  { id: "blocked", key: "collab.filter.blocked" },
  { id: "pending", key: "collab.filter.pending" },
] as const;
type FilterId = (typeof FILTERS)[number]["id"];

function clock(at: number): string {
  const date = new Date(at);
  return String(date.getHours()).padStart(2, "0") + ":" + String(date.getMinutes()).padStart(2, "0");
}

function itemMatches(item: CollabStreamItem, filter: FilterId, blockedAuthors: ReadonlySet<string>): boolean {
  if (filter === "blocked") {
    return item.boardKind === "question" || blockedAuthors.has(item.authorId);
  }
  return true;
}

function Block({ item, cwd, sessionId }: { item: CollabStreamItem; cwd?: string | null; sessionId?: string | null }) {
  const { t } = useI18n();

  if (item.kind === "tool") {
    /* 右上角是一行**摘要**（`2 failed · 5121ms`），不是一个形容词：
       设计稿那块写的就是输出里的数字，读的人一眼知道差多少。 */
    const status = termSummary(item.output ?? "", item.tone);
    /* 有结果摘录就画成终端块（设计稿的 .term）：命令 + 状态 + 有界输出。 */
    if (item.output) {
      return (
        <div className="term">
          <div className="term-head">
            <span className="term-cmd">
              {item.text}
              {item.detail ? " " + item.detail : ""}
            </span>
            <span className="term-exit">{status}</span>
          </div>
          <div className="term-body">
            {termLines(item.output).map((line, index) => (
              <span className="tl" key={index} data-k={line.kind}>
                {line.text}
              </span>
            ))}
          </div>
        </div>
      );
    }
    return (
      <div className="tool">
        <span className="tool-glyph" aria-hidden="true">
          ▸
        </span>
        <span className="tool-name">{item.text}</span>
        {item.detail && <span className="tool-args">{item.detail}</span>}
        <span className="tool-res" data-ok={item.tone === "fail" ? "false" : "true"}>
          {TONE_MARK[item.tone]}{" "}
          {t(item.tone === "fail" ? "collab.tool.fail" : item.tone === "running" ? "collab.tool.running" : "collab.tool.ok")}
        </span>
      </div>
    );
  }

  if (item.kind === "recruit") {
    // 一张卡只讲一个席位：谁进场 / 什么席位 / 待批准。理由与角色名都不再往下摊。
    return (
      <div className="rcruit" data-decision="pending">
        <div className="rc-top">
          <span className="rc-glyph" aria-hidden="true">
            +
          </span>
          <span className="rc-id">{item.text}</span>
          {item.detail && <span className="rc-role">{item.detail}</span>}
          <span className="rc-chip" data-decision="pending">
            {t("collab.recruit.pending")}
          </span>
        </div>
      </div>
    );
  }

  const kind = item.boardKind ?? "note";
  /**
   * 人审门的提问给两个按钮，其余 question 只是提问。
   * 认 loop-board 的固定句式（`<taskId> 等你批：…`）—— 这是我们自己写上去的，
   * 比按作者显示名猜（"自动 loop"）稳。
   */
  const approval = kind === "question" && cwd ? /^(\S+) 等你批/.exec(item.text) : null;
  if (approval) {
    return (
      <div className="note" data-tone="blocked">
        <p className="msg-text">{item.text}</p>
        <LoopApprovalActions cwd={cwd as string} taskId={approval[1]!} sessionId={sessionId} />
      </div>
    );
  }
  /* 形状判断与左栏流水共用一份（lib/collab/model.ts）：长文本不塞语气块。 */
  const shape = boardItemShape(item);
  /* 设计稿的 note 只有 tone，没有 kind 徽标：提问=blocked、答复=ok，其余中性。 */
  const tone =
    shape !== "note"
      ? undefined
      : item.tone === "fail" || kind === "question"
        ? "blocked"
        : item.tone === "ok" || kind === "answer"
          ? "ok"
          : undefined;

  /* 黑板里带换行的 artifact 当作代码块画：文件名取 refs[0]，语言取扩展名。 */
  if (kind === "artifact" && item.text.includes("\n")) {
    const file = item.refs?.[0] ?? "artifact";
    const lang = (file.split(".").pop() ?? "txt").toUpperCase();
    const lines = item.text.split("\n");
    return (
      <div className="code">
        <div className="code-head">
          <span className="code-file">{file}</span>
          <span className="code-lang">{lang}</span>
        </div>
        <pre className="code-body">
          {lines.map((line, index) => (
            <span className="cl" key={index}>
              <span className="ln">{index + 1}</span>
              <span className="sign"> </span>
              <span className="src">{line}</span>
            </span>
          ))}
        </pre>
      </div>
    );
  }

  if (shape === "note") {
    /* 叙事行（note / answer / question）是真正的「回复」，按主对话的排版渲染；
       短提示不折叠，长回答默认收起，避免一整屏原文糊在面板里。 */
    return (
      <div className="note" data-tone={tone}>
        <MarkdownView text={item.text} collapseAt={560} />
      </div>
    );
  }

  if (shape === "record") {
    return (
      <div className="record">
        <span className="record-kind">{t(KIND_KEY[kind])}</span>
        <span className="record-text">{item.text}</span>
      </div>
    );
  }

  const refs = visibleRefs(item.refs);
  return (
    <>
      <div className="msg-text">
        <MarkdownView text={item.text} collapseAt={560} />
      </div>
      {item.assign && item.assign.length > 0 && (
        <ul className="assign">
          {item.assign.map((row) => (
            <li className="assign-row" key={row.seat + "\u0000" + row.task}>
              <span className="assign-seat">{row.seat}</span>
              <span className="assign-task">{row.task}</span>
              {row.files && row.files.length > 0 && (
                <span className="assign-files">{row.files.slice(0, 3).join(" · ")}</span>
              )}
            </li>
          ))}
        </ul>
      )}
      {refs.length > 0 && (
        /* 文件引用改成一排 chip：原先是一串等宽灰字，标签和值一样重，
           既扫不出来也点不动。只留文件名，完整路径放 title，多出来的折成 +N。 */
        <div className="record-refs">
          {refs.slice(0, 3).map((ref) => (
            <span className="record-ref" key={ref} title={ref}>
              {shortRef(ref)}
            </span>
          ))}
          {refs.length > 3 && <span className="record-ref" data-more="true">+{refs.length - 3}</span>}
        </div>
      )}
    </>
  );
}

export function TaskThread({
  groups,
  filter,
  onFilterChange,
  onPost,
  onWarm,
  posting,
  postError,
  error,
  title,
  summary,
  pending,
  blockedAuthors,
  onPick,
  notice,
  noticeTone = "info",
  noticeAction,
  cwd,
  sessionId,
}: {
  groups: readonly StreamGroup[];
  filter: FilterId;
  onFilterChange: (next: FilterId) => void;
  onPost: (text: string, kind: BoardKind) => void;
  /** 输入框拿到焦点：人准备说话了，这时才值得把会话预热起来。 */
  onWarm?: () => void;
  posting: boolean;
  postError: string | null;
  error: string | null;
  title?: string;
  summary?: string;
  pending?: readonly { id: string; name: string; task: string }[];
  blockedAuthors?: readonly string[];
  /** 点头像旁的名字：在任务流板上打开这个节点。 */
  onPick?: (agentId: string) => void;
  /** 派发状态：写板后唤醒主 Agent 的进度 / 失败原因。 */
  notice?: string | null;
  noticeTone?: "info" | "error";
  /** 失败时的下一步（例如冷会话：切回单 Agent 完成信任）。 */
  noticeAction?: { label: string; onClick: () => void } | undefined;
  /** 仓库根：人审门的批复要按 cwd 落到对应项目的 .pi 上。 */
  cwd?: string | null;
  /** 会话 id：批复要写进这块黑板，别人才看得到"谁批的"。 */
  sessionId?: string | null;
}) {
  const { t } = useI18n();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [text, setText] = useState("");
  const [kind, setKind] = useState<BoardKind>("note");
  const kindRef = useRef<HTMLDetailsElement | null>(null);
  /** note 是常态，不值得占一条提示。 */
  const effect = kind === "note" ? null : (EFFECT_KEY[kind] ?? null);
  const pickKind = (next: BoardKind) => {
    setKind(next);
    if (kindRef.current) kindRef.current.open = false;
  };

  const blocked = new Set(blockedAuthors ?? []);
  const pendingRows = filter === "pending" ? (pending ?? []) : [];
  const allItems = groups.flatMap((group) => group.items);
  const items = allItems.filter((item) => itemMatches(item, filter, blocked));
  /** 过滤器上的计数：「待批准 1」是入口的一部分 —— 不点进去也该知道有几条。 */
  const filterCounts: Record<FilterId, number> = {
    all: allItems.length,
    blocked: allItems.filter((item) => itemMatches(item, "blocked", blocked)).length,
    pending: (pending ?? []).length,
  };

  /**
   * 连续的同一作者工具调用收成一组（默认折叠）。
   * 一次 bash 连跑十几条是常态，一行一条会把"这个 Agent 说了什么"挤没；
   * 叙事（note/question/answer）永远展开，工具只给一行摘要。
   */
  type ToolGroup = {
    key: string;
    authorId: string;
    authorName: string;
    role: BoardRole;
    at: number;
    items: CollabStreamItem[];
  };
  type RowBlock = { type: "item"; item: CollabStreamItem } | { type: "tools"; group: ToolGroup };
  const blocks: RowBlock[] = [];
  for (const item of items) {
    if (item.kind !== "tool") {
      blocks.push({ type: "item", item });
      continue;
    }
    const last = blocks[blocks.length - 1];
    if (last?.type === "tools" && last.group.authorId === item.authorId) {
      last.group.items.push(item);
      last.group.at = item.at;
      continue;
    }
    blocks.push({
      type: "tools",
      group: {
        key: item.id,
        authorId: item.authorId,
        authorName: item.authorName,
        role: item.role,
        at: item.at,
        items: [item],
      },
    });
  }
  const rows = blocks.length;

  useEffect(() => {
    const node = scrollRef.current;
    if (!node) return;
    node.scrollTop = node.scrollHeight;
  }, [rows]);

  const submit = () => {
    const value = text.trim();
    if (!value || posting) return;
    onPost(value, kind);
    setText("");
    /* 提完就回到 note：否则「提问」会粘在输入框上，下一条顺手的记录
       又给 gate 加了一笔未决。 */
    setKind("note");
  };

  return (
    <section className="chat" aria-label={t("collab.collab")}>
      <header className="stream-head">
        <div className="stream-title-wrap">
          <h2 className="stream-title">{title ?? t("collab.thread")}</h2>
          {summary && <p className="stream-meta">{summary}</p>}
        </div>
        <div className="seg" role="group" aria-label={t("collab.thread")}>
          {FILTERS.map((option) => (
            <button
              key={option.id}
              type="button"
              onClick={() => onFilterChange(option.id)}
              aria-pressed={filter === option.id}
            >
              {t(option.key)}
              {option.id !== "all" && filterCounts[option.id] > 0 && (
                <span className="seg-count">{filterCounts[option.id]}</span>
              )}
            </button>
          ))}
        </div>
        {error && (
          <span className="msg-flag" style={{ color: "#8A4008", background: "#FDF1E3" }}>
            {error}
          </span>
        )}
      </header>

      <div ref={scrollRef} className="stream" role="log" aria-live="polite" aria-label={t("collab.stream")}>
        {rows === 0 && pendingRows.length === 0 ? (
          <p className="empty-note">{t("collab.emptyStreamHint")}</p>
        ) : null}

        {blocks.map((block, index) => {
          const item = block.type === "item" ? block.item : null;
          const group = block.type === "tools" ? block.group : null;
          const authorId = item ? item.authorId : group!.authorId;
          /**
           * 同一位作者连着说话时只算「一段」：头像和时间只给第一条，
           * 后续条目挂在同一条时间轴的轴线上。否则每个人名都重复一遍，
           * 一屏扫下来分不清哪几条其实是同一个人在一次回答里拆出来的。
           */
          const previous = blocks[index - 1];
          const previousAuthor = previous
            ? previous.type === "item"
              ? previous.item.authorId
              : previous.group.authorId
            : null;
          const leading = previousAuthor !== authorId;
          const authorName = item ? item.authorName : group!.authorName;
          const role = item ? item.role : group!.role;
          const at = item ? item.at : group!.at;
          const flagged = blocked.has(authorId);
          const key = item ? item.id : group!.key;
          const tools = group ? group.items : [];
          return (
            <article
              key={key}
              className="msg"
              data-target="false"
              data-agent={authorId}
              data-group={leading ? "lead" : "cont"}
            >
              {leading && (
                <AgentAvatar
                  id={authorId}
                  avatar={avatarForId(authorId)}
                  status={flagged ? "blocked" : "idle"}
                  size={26}
                />
              )}
              <div className="msg-body">
                <header className="msg-head">
                  <button
                    type="button"
                    className="msg-name"
                    title={authorName}
                    onClick={() => onPick?.(authorId)}
                  >
                    {shortName(authorName) || t(ROLE_KEY[role])}
                  </button>
                  {t(ROLE_KEY[role]) !== shortName(authorName) && (
                    <span className="msg-role">{t(ROLE_KEY[role])}</span>
                  )}
                  {flagged && (
                    <span className="msg-flag" style={{ color: "#8A4008", background: "#FDF3E7" }}>
                      阻塞
                    </span>
                  )}
                  <time className="msg-time">{clock(at)}</time>
                </header>
                <div className="msg-blocks">
                  {item ? (
                    <Block item={item} cwd={cwd} sessionId={sessionId} />
                  ) : tools.length === 1 ? (
                    <Block item={tools[0]!} cwd={cwd} sessionId={sessionId} />
                  ) : (
                    <ToolGroup items={tools} renderItem={(item) => <Block item={item} cwd={cwd} sessionId={sessionId} />} />
                  )}
                </div>
              </div>
            </article>
          );
        })}

        {pendingRows.map((row) => (
          <article key={row.id} className="msg" data-target="false" data-agent={row.id}>
            <span className="msg-body">
              <div className="rcruit" data-decision="pending">
                <div className="rc-top">
                  <span className="rc-glyph" aria-hidden="true">
                    +
                  </span>
                  <span className="rc-id">{row.name}</span>
                  <span className="rc-chip" data-decision="pending">
                    {t("collab.recruit.pending")}
                  </span>
                </div>
                <p className="rc-reason">{row.task}</p>
              </div>
            </span>
          </article>
        ))}
      </div>

      <form
        className="composer"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <div className="composer-box">
          {/* 类型收成左上角一颗 chip：平时的输入就是「记录」，不必先选模式；
              只有 产物 / 答复 / 提问 / 认领 才需要点开挑。 */}
          <div className="composer-head">
            <details
              className="kind-pick"
              ref={kindRef}
              onKeyDown={(event) => {
                if (event.key === "Escape" && kindRef.current?.open) {
                  kindRef.current.open = false;
                  event.stopPropagation();
                }
              }}
            >
              <summary className="kind-chip" title={t("collab.composer.kindLabel")}>
                <i aria-hidden="true" data-kind={kind} />
                {t(KIND_KEY[kind])}
                <span className="kind-caret" aria-hidden="true">
                  ▾
                </span>
              </summary>
              <div className="kind-menu" role="group" aria-label={t("collab.composer.kindLabel")}>
                {KIND_PRIMARY.map((option) => (
                  <button
                    key={option}
                    type="button"
                    className="kind-item"
                    aria-pressed={kind === option}
                    onClick={() => pickKind(option)}
                  >
                    <span className="kind-item-name">{t(KIND_KEY[option])}</span>
                    <span className="kind-item-note">{t(EFFECT_KEY[option]!)}</span>
                  </button>
                ))}
                <span className="kind-sep">{t("collab.composer.kind.low")}</span>
                {KIND_SECONDARY.map((option) => (
                  <button
                    key={option}
                    type="button"
                    className="kind-item"
                    aria-pressed={kind === option}
                    onClick={() => pickKind(option)}
                  >
                    <span className="kind-item-name">{t(KIND_KEY[option])}</span>
                    <span className="kind-item-note">{t(EFFECT_KEY[option]!)}</span>
                  </button>
                ))}
              </div>
            </details>
            {effect && (
              <span className="composer-effect" data-tone={kind === "question" ? "warn" : "info"}>
                {t(effect)}
              </span>
            )}
          </div>
          <textarea
            value={text}
            onChange={(event) => setText(event.target.value)}
            onFocus={() => onWarm?.()}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                submit();
              }
            }}
            rows={2}
            placeholder={t("collab.composer.placeholder")}
            aria-label={t("collab.composer.placeholder")}
          />
          <div className="composer-row">
            {/* 交付 / 答复必须能从面板闭合：gate 的「交付物」「未决提问」两条只能在这里推进，
                否则得等 Agent 自己拿到 board 工具。 */}
            {postError && (
              <span className="composer-hint" style={{ color: "#B42318" }}>
                {postError}
              </span>
            )}
            {notice && (
              <span
                className="composer-hint"
                role="status"
                style={noticeTone === "error" ? { color: "#B42318" } : undefined}
              >
                {notice}
                {noticeAction && (
                  <button type="button" className="composer-hint" style={{ marginLeft: 6, textDecoration: "underline" }} onClick={noticeAction.onClick}>
                    {noticeAction.label}
                  </button>
                )}
              </span>
            )}
            <span className="composer-hint">{t("collab.composer.hint")}</span>
            <button type="submit" className="btn-send" disabled={posting || text.trim().length === 0}>
              {posting ? t("collab.composer.sending") : t("collab.composer.send")}
            </button>
          </div>
        </div>
      </form>
    </section>
  );
}

export type { FilterId };
