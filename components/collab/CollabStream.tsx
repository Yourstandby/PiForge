"use client";

/**
 * 左栏：协作流水。
 *
 * 黑板记录和工具调用合成一条时间线 —— 看的人关心的是"这件事什么时候发生"，
 * 不是"它属于哪个接口"。同一作者 2 分钟内的连续行并成一组，只画一个头像。
 *
 * 排版直接复用设计稿的类名（.stream / .msg / .msg-head / .msg-text / .note /
 * .record / .tool，见 app/globals.css 的 .pf-collab 分区）：
 * 之前这里用 Tailwind 重写了一遍同名字号，结果是「看起来像」但行高、头像尺寸、
 * 分隔线、角色标签全和设计稿差一截 —— 右栏 TaskThread 用的是类名，于是左右两栏
 * 同一条消息排版都不一样。设计稿是唯一权威，要对齐就对齐类名，别再抄数值。
 */
import { useEffect, useState } from "react";
import type { BoardAttachment, BoardKind, BoardRole } from "@contract/domains/board";
import type { TranslationKey } from "@/lib/i18n";
import {
  avatarForId,
  boardItemShape,
  formatToolDuration,
  groupActivity,
  shortName,
  shortRef,
  visibleRefs,
  type CollabStreamItem,
  type StreamGroup,
} from "@/lib/collab/model";
import { attachmentHref, mimeForName } from "@/lib/collab/attachment";
import { useI18n } from "../I18nProvider";
import { ImageLightbox } from "../chat-input/ImageLightbox";
import { AgentAvatar } from "./AgentAvatar";
import { ToolGroup } from "./ToolGroup";
import { useStickToBottom } from "./useStickToBottom";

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

/**
 * 交证徽标（设计稿里没有，按既有 .record-kind 的视觉语言补：小方块 + 一行字）。
 *
 * 三档颜色有明确含义，不要合并：
 *   ok   = 验过且通过（可以放过）
 *   fail = 验过但红了（**先修红**，比没验过更该被看见）
 *   none = 交了口但没验（最常见的假完成）
 * 复核另给一个独立小标记：验过 ≠ 被人看过，两件事混在一起就分不清该叫谁来。
 */
function EvidenceBadges({ evidence }: { evidence: CollabStreamItem["evidence"] }) {
  if (!evidence) return null;
  const { tone, label, reviewed } = evidence;
  const toneText = tone === "ok" ? "已验" : tone === "fail" ? "验失败" : "未验";
  return (
    <span className="ml-1 inline-flex flex-wrap items-center gap-1 align-middle">
      <span
        className="rounded px-1 font-mono text-[10px] leading-4"
        data-evidence={tone}
        style={{
          background: tone === "ok" ? "#ECFDF3" : tone === "fail" ? "#FEF2F2" : "#F7F8FA",
          color: tone === "ok" ? "#067647" : tone === "fail" ? "#B42318" : "#6B7280",
        }}
        title={label || toneText}
      >
        {toneText}
        {label ? " · " + label : ""}
      </span>
      {reviewed && (
        <span
          className="rounded px-1 font-mono text-[10px] leading-4"
          data-evidence="reviewed"
          style={{ background: "#EFF6FF", color: "#1D4ED8" }}
          title="有作者之外的席位复核过"
        >
          已复核
        </span>
      )}
    </span>
  );
}

const TONE_MARK = { ok: "✓", fail: "✕", running: "◐", info: "·" } as const;

/**
 * note 是带底色的语气块，不是正文行（设计稿 .note[data-tone]）。
 * 没有 data-tone 时走默认灰底，所以 info 不写属性。
 */
function noteTone(tone: CollabStreamItem["tone"]): "ok" | "blocked" | undefined {
  if (tone === "ok") return "ok";
  if (tone === "fail") return "blocked";
  return undefined;
}

/**
 * 附件条：图片给缩略图，点开走对话里同一套 ImageLightbox
 * （滚轮/按钮缩放、拖拽平移、旋转、下载、复制、← → 换图、Esc 关闭）。
 *
 * 以前这里是 `<a target="_blank">`：点一下整页跳去 /api/files，回来对话位置全丢，
 * 也没法放大细看。现在只在查看器里操作，人不会被带离对话。
 */
function AttachmentRow({ items, cwd }: { items: readonly BoardAttachment[]; cwd?: string | null }) {
  const [openIndex, setOpenIndex] = useState<number | null>(null);
  if (items.length === 0) return null;
  const href = (path: string): string => attachmentHref(cwd, path);
  /* 只把同一条消息里的图片收进同一个查看器，← → 才能在本条内换图。 */
  const images = items.filter((item) => item.kind === "image");
  return (
    <>
    <ul className="attachments">
      {items.map((item) => (
        <li key={item.path} className="attachment" data-kind={item.kind}>
          {item.kind === "image" ? (
            <button
              type="button"
              className="attachment-thumb"
              title={item.path}
              aria-label={item.name}
              onClick={() => setOpenIndex(images.findIndex((row) => row.path === item.path))}
            >
              {/* 直接走 /api/files 预览流：不额外做上传，附件已经落盘。 */}
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={href(item.path)} alt={item.name} loading="lazy" />
            </button>
          ) : (
            <a className="attachment-file" href={href(item.path)} target="_blank" rel="noreferrer" title={item.path}>
              ▤ {item.name}
            </a>
          )}
        </li>
      ))}
    </ul>
    {/* 查看器 portal 到 body，挂在 <ul> 里只是可读性问题；放外面免得 <li> 语义被污染。 */}
    {openIndex !== null && openIndex >= 0 && (
        <ImageLightbox
          images={images.map((image) => ({
            data: "",
            mimeType: mimeForName(image.name),
            previewUrl: href(image.path),
          }))}
          index={openIndex}
          onIndexChange={setOpenIndex}
          onClose={() => setOpenIndex(null)}
        />
      )}
    </>
  );
}

function ItemLine({ item, cwd }: { item: CollabStreamItem; cwd?: string | null }) {
  const { t } = useI18n();
  // 思考卡：默认折叠一行「思考过程 · N 段 · tokens · 费用」，点开看推理原文。
  if (item.thought) {
    const { tokens, cost, turn } = item.thought;
    return (
      <details className="tool think">
        <summary className="think-head">
          <span className="tool-glyph" aria-hidden="true">
            ✧
          </span>
          <span className="tool-name">{t("collab.think.title")}</span>
          {typeof turn === "number" && <span className="tool-args">{t("collab.think.turn", { turn })}</span>}
          {typeof tokens === "number" && <span className="tool-args">{tokens} tokens</span>}
          {typeof cost === "number" && cost > 0 && <span className="tool-args">¥{cost.toFixed(6)}</span>}
        </summary>
        <p className="think-body">{item.thought.thinking}</p>
      </details>
    );
  }
  if (item.kind === "tool") {
    /* 耗时写法与折叠后的组行同一份（formatToolDuration），两处不许各说各的。 */
    const duration = formatToolDuration(item.durationMs);
    return (
      /* data-tone 给样式层一个语义钩子：失败的工具调用原来和成功同一个灰，
         一次 bash 报错在流水里完全看不出来。字形与左侧竖线按 tone 上色。 */
      <div className="tool" data-tone={item.tone}>
        <span className="tool-glyph" aria-hidden="true">
          {TONE_MARK[item.tone]}
        </span>
        <span className="tool-name">{item.text}</span>
        {item.detail && <span className="tool-args">{item.detail}</span>}
        {duration && (
          <span className="tool-args">
            {item.tone === "running" ? "…" : ""}
            {duration}
          </span>
        )}
      </div>
    );
  }
  // 招募：一张卡只讲一个席位（谁进场、什么角色、待批准），不再往下摊理由。
  if (item.kind === "recruit") {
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
  const shape = boardItemShape(item);
  if (shape === "note") {
    return (
      <>
        <p className="note" data-tone={noteTone(item.tone)}>
          {item.text}
        </p>
        <AttachmentRow items={item.attachments ?? []} cwd={cwd} />
      </>
    );
  }
  if (shape === "record") {
    return (
      <>
        <div className="record">
          <span className="record-kind">{t(KIND_KEY[kind])}</span>
          <span className="record-text">{item.text}</span>
          <EvidenceBadges evidence={item.evidence} />
        </div>
        {/* 短记录（claim / task / grant）以前只有一行灰字，贴的图会被吞掉：
            人贴图问"这个怎么改"就是一条 claim，右栏看得见、左栏全丢。
            附件条不挑形状，短记录也要挂在记录行下面。 */}
        <AttachmentRow items={item.attachments ?? []} cwd={cwd} />
      </>
    );
  }
  // answer / question：设计稿里正文就是干净的一行 .msg-text，没有内联徽章。
  return (
    <>
      <p className="msg-text">{item.text}</p>
      <AttachmentRow items={item.attachments ?? []} cwd={cwd} />
      <EvidenceBadges evidence={item.evidence} />
      {visibleRefs(item.refs).length > 0 && (
        <ul className="mt-1 flex flex-wrap gap-1">
          {visibleRefs(item.refs).slice(0, 2).map((ref) => (
            <li
              key={ref}
              className="max-w-full truncate rounded border border-[#E8EAEE] bg-[#F7F8FA] px-1 font-mono text-[10px] leading-4 text-[#6B7280]"
            >
              {shortRef(ref)}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

export function CollabStream({
  groups,
  cwd,
  follow,
  onToggleFollow,
  error,
  onSelectAgent,
}: {
  groups: readonly StreamGroup[];
  /** 仓库根：附件预览要按它拼 /api/files 路径（缺省时按相对路径直读）。 */
  cwd?: string | null;
  follow: boolean;
  onToggleFollow: () => void;
  error: string | null;
  onSelectAgent: (agentId: string) => void;
}) {
  const { t } = useI18n();

  // 同一组里又来了新行时 length 不变，所以要盯最后一组的 items 数。
  const lastCount = groups[groups.length - 1]?.items.length ?? 0;
  /**
   * 贴底只看滚动位置：人往上划就松开，回到底部自动接上。
   * 外面的 follow 开关仍然生效 —— 它表达「就算我翻上去也保持跟随」，
   * 是本钩子的强制开关，不是替代品。
   */
  const { ref: scrollRef, stuck, followIfStuck, scrollToBottom } = useStickToBottom<HTMLDivElement>();
  const pin = follow || stuck;
  useEffect(() => {
    if (!pin) return;
    followIfStuck();
    // scrollHeight 在下一个渲染帧才更新完，贴底要再补一次。
    const raf = requestAnimationFrame(() => followIfStuck());
    return () => cancelAnimationFrame(raf);
  }, [groups.length, lastCount, pin, followIfStuck]);
  /* follow 从开变关时要立刻重判：关掉跟随但人在底部，仍应当贴底。 */
  useEffect(() => {
    if (follow) scrollToBottom();
  }, [follow, scrollToBottom]);

  return (
    /* 必须带 .stream：滚动区、内边距、.msg 的行距都挂在 .pf-collab .stream 上。
       portal 出去的协作工作台没有 .pf-collab .app 那层包裹时，这里就是唯一锚点。 */
    <section className="stream flex h-full min-w-0 flex-col">
      <header className="stream-head">
        <div className="stream-title-wrap">
          <h2 className="stream-title">{t("collab.stream")}</h2>
          <p className="stream-meta">{groups.length}</p>
        </div>
        {error && (
          <span className="msg-flag" style={{ color: "var(--warn-ink)", background: "var(--warn-bg)" }}>
            {error === "channel" ? t("collab.channelLost") : t("collab.error", { error })}
          </span>
        )}
        <div className="seg seg-xs">
          <button type="button" aria-pressed={follow} onClick={onToggleFollow} title={t("collab.followHint")}>
            {follow ? t("collab.followOn") : t("collab.followOff")}
          </button>
        </div>
      </header>

      <div
        ref={scrollRef}
        className="stream"
        role="log"
        aria-live="polite"
        aria-label={t("collab.stream")}
        /* 人翻上去看历史时，新消息不该带 announcement，否则读屏会把整段历史重读。 */
        aria-relevant="additions"
      >
        {groups.length === 0 ? (
          <p className="empty-note">
            {t("collab.emptyStream")}
            <br />
            {t("collab.emptyStreamHint")}
          </p>
        ) : (
          groups.map((group) => (
            <article key={group.key} className="msg" data-target="false" data-agent={group.authorId}>
              <AgentAvatar
                id={group.authorId}
                avatar={avatarForId(group.authorId)}
                status="idle"
                size={26}
              />
              <div className="msg-body">
                <header className="msg-head">
                  <button
                    type="button"
                    className="msg-name"
                    title={group.authorName}
                    onClick={() => onSelectAgent(group.authorId)}
                  >
                    {shortName(group.authorName)}
                  </button>
                  <span className="msg-role">{t(ROLE_KEY[group.role])}</span>
                  {/* 时间戳已删：每条右侧那串 HH:MM 与顶栏的轮次/时钟重复，扫读时只添噪。 */}
                </header>
                <div className="msg-blocks">
                  {/*
                    拆成"正文块 / 工具块对"各自带附件。
                    原先把整组丢进 groupTools 再逐块渲染，附件是无条件挂在正文下面的，
                    而"一条短 note/claim 后面紧跟一串工具调用"是协作流的常态：
                    组里只要有工具，正文那块的渲染结果就不再是唯一子节点，
                    图就跟着丢了。这里按分块边界把附件挂到它真正所属的正文块上。
                    groupTools 的切分不变，左右两栏仍是同一套规则。
                  */}
                  {/* 连续工具调用收成一行摘要，点开才展开（与右栏同一套切分规则）。 */}
                  {groupActivity(group.items).map((block) =>
                    block.type === "item" ? (
                      <ItemLine key={block.item.id} item={block.item} cwd={cwd} />
                    ) : block.group.items.length === 1 ? (
                      <ItemLine key={block.group.key} item={block.group.items[0]!} cwd={cwd} />
                    ) : (
                      <ToolGroup
                        key={block.group.key}
                        items={block.group.items}
                        renderItem={(item) => <ItemLine item={item} cwd={cwd} />}
                      />
                    ),
                  )}
                </div>
              </div>
            </article>
          ))
        )}
      </div>
    </section>
  );
}
