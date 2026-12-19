"use client";

import { DispatchConfirmBar, EMPTY_POLICY, policyPayload, type DispatchPolicyDraft } from "./DispatchConfirmBar";
import { DecisionKeyBadge } from "./DecisionKeyBadge";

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
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  BOARD_MAX_ATTACHMENTS,
  BOARD_SCOPE_NUDGE_REF,
  type BoardAssignment,
  type BoardAttachment,
  type BoardKind,
  type BoardRole,
} from "@contract/domains/board";
import type { TranslationKey } from "@/lib/i18n";
import type { CollabTask } from "@/lib/collab/model";
import {
  avatarForId,
  type CollabAvatar,
  boardItemShape,
  shortRef,
  shortName,
  visibleRefs,
  type CollabAgent,
  type CollabStreamItem,
  type CollabTriageSignal,
  type StreamGroup,
} from "@/lib/collab/model";
import { termLines, termSummary } from "@/lib/collab/term";
import { ScopeNudgeCard } from "./ScopeNudgeCard";
import { useI18n } from "../I18nProvider";
import {
  commitAttachments,
  clipboardHasImage,
  filesFromDataTransfer,
  hasFileDrag,
  attachmentHref,
  imageFromClipboard,
  mimeForName,
  toPendingAttachments,
  type PendingAttachment,
} from "@/lib/collab/attachment";
import { type DecisionChoice } from "@/lib/collab/decision";
import { describeAttachFailures, postReset, submitBlock } from "@/lib/collab/composer-submit.ts";
import { ImageLightbox } from "../chat-input/ImageLightbox";
import { DecisionPrompt } from "./DecisionPrompt";
import { LoopApprovalActions } from "./LoopApprovalActions";
import { AgentAvatar } from "./AgentAvatar";
import { AgentMentionPicker, aliveMentions, filterMentionCandidates, mentionQueryAt, moveMentionCursor, type AgentMention, type MentionQuery } from "./AgentMention";
import { SlashPicker } from "./SlashPicker";
import { useSlashMenu } from "@/hooks/useSlashMenu";
import { applySlashInsert, type SlashCommandItem } from "@/lib/slash-commands";
import { meterByTurn, meterForItems, meterFromRounds, type SegmentMeter, type UsageRound } from "@/lib/collab/usage";
import { agentsFeed } from "@/lib/collab/live-store";
import { formatTokenCount } from "@/lib/token-format";
import { estimateImageTokens } from "@/lib/image-attachment";
import type { PlanStrip } from "@/lib/collab/plan-strip";
import { useCurrency } from "@/hooks/useCurrency";
import { useCollabUi } from "@/hooks/useCollabUiMemory";
import { ToolGroup } from "./ToolGroup";
import { useStickToBottom } from "./useStickToBottom";
import {
  ActivityBar,
  type ActivityAgent,
  type ActivityHandoff,
  type ProgressStrip,
} from "./ActivityBar";
import { TriageBar } from "./TriageBar";
import { splitLiveRows, stabilizeStreaming } from "@/lib/collab/stream-live";
import { MarkdownView } from "../MarkdownView";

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

const TONE_MARK = { ok: "✓", fail: "✕", running: "◐", info: "·" } as const;

/** 空数组常量：useMemo 里写 [] 会让依赖比较每次都认为变了。 */
const EMPTY_ROUNDS: readonly UsageRound[] = [];



const FILTERS = [
  { id: "all", key: "collab.filter.all" },
  { id: "blocked", key: "collab.filter.blocked" },
  { id: "pending", key: "collab.filter.pending" },
] as const;
type FilterId = (typeof FILTERS)[number]["id"];

/** 待批准席位的最小形状（RecruitBar 的 PendingRecruit 与它结构一致）。 */
interface PendingRecruitRow {
  id: string;
  name: string;
  task: string;
  decision?: "pending" | "approved" | "rejected";
}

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

/**
 * 流里的这一行是不是「还挂着那一条提问」。
 * 流里的黑板行不带 seq（见 CollabStreamItem），所以按正文对齐：同一段文字就是同一条。
 */
function isOpenQuestion(item: CollabStreamItem, question: string): boolean {
  return item.kind === "board" && item.boardKind === "question" && item.text.trim() === question.trim();
}

/**
 * 附件条：贴在消息里的图必须以缩略图出现，不能只剩一行文件名 —— 人回头翻记录
 * 认不出当时贴的是哪张。
 *
 * 单独抽成组件是因为它不该跟「正文形状」绑定：note / record / artifact / 人审提问
 * 各有一条自己的渲染分支，附件若只挂在某一个分支里，其余分支就整组吞掉图片
 * （左栏流水踩过同一个坑，右栏这里也漏了）。形状分支只管正文，附件条挂在所有分支外面。
 */
/**
 * 「显示这么大，实际传进去多少 token」：缩略图是原图裁切，进 prompt 的是
 * 压缩后那份。尺寸在落盘时随附件记下（BoardAttachment.width/height），
 * 这里算 Anthropic 口径的视觉 token（≈ 像素/750）给人一个量级。
 * 老附件没有尺寸就不显示 —— 不猜。
 */
function attachTokenLabel(file: BoardAttachment): string | null {
  if (file.kind !== "image" || !file.width || !file.height) return null;
  return formatTokenCount(estimateImageTokens(file.width, file.height)) + " · " + file.width + "×" + file.height;
}

/**
 * 一张缩略图 = 一条按钮。抽出来只为一件事：**接住 404**。
 *
 * 附件是磁盘上的真文件，会被移走、改名、或者换机器后路径失效；`<img>` 加载失败时
 * 浏览器只会画一个破图图标 + 截断的 alt（`.pi/attachments/mxe7rurc-image.webp`
 * 第 3 条消息里那个孤零零的框）。人无法区分「文件没了」「还没加载完」「路径不对」，
 * 只能靠猜 —— 而这三件事的处理方式完全不同。
 *
 * 降级态用 dashed 边框 + 文件名替身：仍然可点（点开由查看器给出明确报错），
 * 但不再伪装成一张图。token 角标在破图时没有意义，一并撤掉。
 */
function RecordAttachThumb({
  href,
  name,
  meter,
  label,
  onOpen,
}: {
  href: string;
  name: string;
  meter?: string | null;
  label: string;
  onOpen: () => void;
}) {
  const [broken, setBroken] = useState(false);
  return (
    <button
      type="button"
      className={broken ? "record-attach-thumb is-broken" : "record-attach-thumb"}
      onClick={onOpen}
      /* 可达名与视觉一致：读屏器听到的必须能分清"哪一张、多大、多少个 token"，
         否则一串「预览附件」谁也认不出是哪张。破图态角标不渲染，meter 就不进名字 ——
         悬停说有 token、眼睛看不到，是最容易让人怀疑自己看错的那种不一致。 */
      title={[name, broken ? null : meter].filter(Boolean).join(" · ")}
      aria-label={[label, name, broken ? null : meter].filter(Boolean).join(" · ")}
    >
      {broken ? (
        <>
          <span className="record-attach-broken" aria-hidden>
            ▧
          </span>
          <span className="record-attach-name">{name}</span>
        </>
      ) : (
        /* eslint-disable-next-line @next/next/no-img-element */
        <img src={href} alt={name} loading="lazy" onError={() => setBroken(true)} />
      )}
      {/* 缩略图只是原图的裁切，真正进 prompt 的尺寸与 token 落在这里。 */}
      {!broken && meter ? <span className="attachment-meter">{meter}</span> : null}
    </button>
  );
}

function RecordAttachments({
  item,
  cwd,
  onPreviewImages,
}: {
  item: CollabStreamItem;
  cwd?: string | null;
  onPreviewImages?: (images: readonly { src: string; name: string }[], index: number) => void;
}) {
  const { t } = useI18n();
  const files = item.attachments ?? [];
  if (files.length === 0) return null;
  /* 本条记录里的全部图片：查看器要能在这组里 ← → 翻。 */
  const images = files.filter((row) => row.kind === "image");
  return (
    /* 图片走 /api/files 读原文件（附件目录不在 public 下），点击开大图。 */
    <div className="record-attachments">
      {files.map((file) => {
        /* 必须带 cwd：/api/files 只认绝对路径，相对路径会被当成盘符根（404 破图）。 */
        const href = attachmentHref(cwd, file.path);
        return file.kind === "image" ? (
          <RecordAttachThumb
            key={file.path}
            href={href}
            name={file.name}
            meter={attachTokenLabel(file)}
            label={t("collab.composer.previewAttachment")}
            onOpen={() =>
              onPreviewImages?.(
                images.map((row) => ({ src: attachmentHref(cwd, row.path), name: row.name })),
                images.findIndex((row) => row.path === file.path),
              )
            }
          />
        ) : (
          <a key={file.path} className="record-ref" href={href} title={file.path} target="_blank" rel="noreferrer">
            ▤ {file.name}
          </a>
        );
      })}
    </div>
  );
}

/**
 * 派活明细：结构化字段必须在**每个形状分支**里都出现。
 *
 * 之前只有最后那条默认分支画了 assign，note / record 分支把它整块吞掉 ——
 * 「派给谁、碰哪些文件」就只剩正文里的散文，而散文不受任何校验（一句「只碰这两个
 * 文件」后面只列了一条，也不会有任何东西报错）。文件改成 chip：一排等宽灰字既扫不动，
 * 也点不出全路径。
 */
function AssignRows({ assign, lead }: { assign?: readonly BoardAssignment[]; lead?: boolean }) {
  if (!assign || assign.length === 0) return null;
  return (
    <ul className={lead ? "assign is-lead" : "assign"}>
      {assign.map((row) => (
        <li className="assign-row" key={row.seat + "\u0000" + row.task}>
          <span className="assign-seat">{row.seat}</span>
          <span className="assign-task">{row.task}</span>
          {row.files && row.files.length > 0 && (
            <span className="assign-files" title={row.files.join("\n")}>
              {row.files.slice(0, 3).map((file) => (
                <span className="assign-file" key={file}>
                  {shortRef(file)}
                </span>
              ))}
              {row.files.length > 3 && (
                <span className="assign-file" data-more="true">
                  +{row.files.length - 3}
                </span>
              )}
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

/**
 * 派活回执：只留一行「已并入派活 #N」。
 *
 * 「正文 / assign 行 / 已派给 Coder（黑板 #11）」是同一件事的三遍。归并判定在
 * lib/collab/model.ts 的 mergeReceipts（只认正文里的 #seq 硬锚点），这里只负责画。
 * 原文没有丢：点开就是原文，折叠的是重复，不是事实。
 */
function MergedReceipt({ item }: { item: CollabStreamItem }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="receipt" data-open={open ? "true" : undefined}>
      <span className="receipt-mark" aria-hidden="true">
        ↳
      </span>
      <span className="receipt-text">已并入派活 #{item.mergedInto}</span>
      <button
        type="button"
        className="msg-badge receipt-more"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        {open ? "收起" : "展开原文"}
      </button>
      {open && <span className="receipt-body">{item.text}</span>}
    </div>
  );
}

function Block({
  item,
  cwd,
  sessionId,
  onPreviewImages,
  onRepost,
  onPrefillDraft,
  posting,
}: {
  item: CollabStreamItem;
  cwd?: string | null;
  sessionId?: string | null;
  /** 范围卡上的「重派」：走的是人按输入框那次提交，和手打同一条路。 */
  onRepost?: (text: string, kind: BoardKind) => void;
  /** 范围卡上的「改范围再派」：只填进输入框，不发 —— 人不确认就没有副作用。 */
  onPrefillDraft?: (text: string) => void;
  posting?: boolean;
  /**
   * 点记录里的缩略图 → 交给外层查看器。
   * 传的是**本条记录里的整组图**（不止被点的那张），查看器里才能 ← → 换图。
   */
  onPreviewImages?: (images: readonly { src: string; name: string }[], index: number) => void;
}) {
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
    /**
     * 思考行（`item.thought`）默认只占一行，点开才看推理原文。
     *
     * 之前这里也走下面的单行 <div class="tool">：CSS 里 `.think > .think-head`
     * 与 `.think-body` 早就写好了，但 JSX 从来没产出过这层结构，
     * 于是「思考过程」被画成一条普通工具行 —— 推理正文（item.detail）压根没渲染，
     * 勾着的那一行点上去也毫无反应。
     */
    if (item.thought && item.detail) {
      return (
        <details className="tool think">
          <summary className="think-head">
            <span className="tool-glyph" aria-hidden="true">
              ▸
            </span>
            <span className="tool-name">{item.text}</span>
            <span className="tool-res" data-ok="true">
              {TONE_MARK[item.tone]}{" "}
              {t(item.tone === "running" ? "collab.tool.running" : "collab.tool.ok")}
            </span>
          </summary>
          <div className="think-body">{item.detail}</div>
        </details>
      );
    }
    return (
      <div className="tool">
        <span className="tool-glyph" aria-hidden="true">
          ▸
        </span>
        <span className="tool-name">{item.text}</span>
        {item.detail && <span className="tool-args">{item.detail}</span>}
        {/* 这一行只有颜色会变（失败红、成功绿），读屏拿不到任何区别 —— 把状态词
            显式交给 aria-label，图标仍对视觉用户隐藏。 */}
        <span
          className="tool-res"
          data-ok={item.tone === "fail" ? "false" : "true"}
          aria-label={t(item.tone === "fail" ? "collab.tool.fail" : item.tone === "running" ? "collab.tool.running" : "collab.tool.ok")}
        >
          <span aria-hidden="true">{TONE_MARK[item.tone]}{" "}</span>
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
      <>
        <div className="note" data-tone="blocked">
          <p className="msg-text">{item.text}</p>
          <LoopApprovalActions cwd={cwd as string} taskId={approval[1]!} sessionId={sessionId} />
        </div>
        <RecordAttachments item={item} cwd={cwd} onPreviewImages={onPreviewImages} />
      </>
    );
  }
  /**
   * 范围被拦下：全流程里唯一需要人动手的节点，所以不按普通 note 渲染。
   * 它是「说明 + 可点的候选范围」，不是一句汇报 —— 之前它和一条普通记录同形，
   * 人一眼扫过去，然后等一个永远不会来的派活。
   */
  if ((item.refs ?? []).some((ref) => ref.trim() === BOARD_SCOPE_NUDGE_REF)) {
    const reason = (item.refs ?? []).find((ref) => ref.trim().startsWith("reason:"))?.trim().slice(7);
    return (
      <>
        <div className="note" data-tone="blocked">
          <MarkdownView text={item.text} />
          <ScopeNudgeCard
            rows={item.assign ?? []}
            reason={reason}
            onRepost={onRepost ? (text, kind) => onRepost(text, kind) : undefined}
            onPrefill={onPrefillDraft}
            posting={posting}
          />
        </div>
        <RecordAttachments item={item} cwd={cwd} onPreviewImages={onPreviewImages} />
      </>
    );
  }

  /**
   * 派活没落地：上游写了 ref，下游却没把席位拉起来（认不出席位 / spawn 失败）。
   *
   * 这条记录以前和一句普通 note 完全同形：人 @ 了 UI，UI 没起来，板上只有一行
   * 灰字，扫过去就当是寒暄 —— 于是「派了活但没人接」这件事在人眼里等于没发生。
   * 它和范围拦截一样属于「要人知道、多半还得人动手」的语气，所以共用暖色 note，
   * 并额外带前置字形：别只靠底色区分（WCAG 1.4.1）。
   */
  const dispatchMiss = (item.refs ?? []).find((ref) => {
    const trimmed = ref.trim();
    return trimmed === "dispatch:miss" || trimmed === "dispatch:failed";
  });
  if (dispatchMiss) {
    return (
      <>
        <div className="note" data-tone="blocked" data-dispatch="miss">
          <MarkdownView text={item.text} />
        </div>
        <RecordAttachments item={item} cwd={cwd} onPreviewImages={onPreviewImages} />
      </>
    );
  }

  /* 派活回执：内容已经并进那条派活，这里只留一行状态（原文可展开）。 */
  if (item.mergedInto !== undefined) {
    return (
      <>
        <MergedReceipt item={item} />
        <RecordAttachments item={item} cwd={cwd} onPreviewImages={onPreviewImages} />
      </>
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
      <>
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
        <RecordAttachments item={item} cwd={cwd} onPreviewImages={onPreviewImages} />
      </>
    );
  }

  if (shape === "note") {
    /* 叙事行（note / answer / question）是真正的「回复」：交给 MarkdownView 渲染，
       和主对话同一套插件 + 同一套 .markdown-body 排版（段落、列表、标题、行内代码、
       代码块、折叠渐隐）。之前这里是把原文塞进 <p class="msg-text"> 再 pre-wrap ——
       模型的换行被当成段落，段距=行距，编号藏在标点里，四百字就是一面字墙。
       颜色仍由 .note 继承（data-tone 只决定边框与文字色）。 */
    /* 附件条挂在形状分支外面：贴图 + 一句话（note）是最常见的发图方式，
       以前这条分支直接 return，图整组被吞，看着像没贴上。 */
    return (
      <>
        <div className="note" data-tone={tone}>
          <MarkdownView text={item.text} />
          <AssignRows assign={item.assign} />
        </div>
        <RecordAttachments item={item} cwd={cwd} onPreviewImages={onPreviewImages} />
      </>
    );
  }

  if (shape === "record") {
    return (
      <>
        <div className="record">
          <span className="record-kind">{t(KIND_KEY[kind])}</span>
          <span className="record-text">{item.text}</span>
        </div>
        {/* 一行记录也是一条派活时，明细挂在行下面：塞进 .record 的 flex 行里会把正文挤扁。 */}
        <AssignRows assign={item.assign} />
        <RecordAttachments item={item} cwd={cwd} onPreviewImages={onPreviewImages} />
      </>
    );
  }

  const refs = visibleRefs(item.refs);
  return (
    <>
      {/* 「回复 + 附加信息（assign / refs）」的行：正文同样走 MarkdownView，
          不传 summary —— 摘要一旦优先，正文又被 20 字顶掉，看着像回答没说完。 */}
      {/* 结构化的派活明细置顶：它才是这条记录的可执行部分，正文是"为什么这么拆"。 */}
      <AssignRows assign={item.assign} lead />
      <MarkdownView text={item.text} />
      <RecordAttachments item={item} cwd={cwd} onPreviewImages={onPreviewImages} />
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
  streaming = null,
  streamingAction = null,
  agents = [],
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
  statusOf,
  /** 视图模型：只要它的 triage（租约过期 / 未验交付）两个信号，别的都从别的 prop 来。 */
  triage = [],
  selectedId,
  blockedAuthors,
  onPick,
  decision,
  onDecide,
  onApprovePending,
  onRejectPending,
  notice,
  noticeTone = "info",
  noticeRaw,
  noticeAction,
  cwd,
  sessionId,
  memoryKey,
  avatars,
  activeAgents,
  handoff,
  progress,
  plan,
  tasks,
  queued,
  onStopAgent,
  readOnly = false,
  readOnlyReason,
  closedDecisionKeys,
}: {
  groups: readonly StreamGroup[];
  /**
   * 主 Agent 本轮正在输出的末尾一段（Host 每 500ms 节流推一次）。
   * 只画「进行中气泡」：正文落板后由正式条目接管，两者不同时出现。
   */
  streaming?: string | null;
  /** 进行中气泡的副标题：主 Agent 最近一次工具调用（正在读 X / 正在跑 bash）。 */
  streamingAction?: string | null;
  /**
   * 输入框 `@` 的候选来源：Task Flow 里真实存在的 agent。
   * 默认不含已归档（临时子 Agent / 收工的席位）：它们接不了活，列出来只会让人
   * 点到不回话的人。
   *
   * 传空数组等于关掉提及 —— 候选为空时浮层不渲染，输入框行为与以前一致。
   */
  agents?: readonly CollabAgent[];
  /** 作者 id → 状态：只用来给「在跑的人」头加呼吸外圈。 */
  statusOf?: (agentId: string) => string;
  filter: FilterId;
  onFilterChange: (next: FilterId) => void;
  /**
   * 提交一条记录。
   *
   * `mentions` 是被 `@` 选中的人和 id：写板时经 mentionRefs 变成 refs ——
   * 认得出席位写 `assign:<seatId>`（派活），认不出写 `to:<id>`（只是给人看），
   * 让"这条是给谁的"成为事实而不是从正文里解析出来的猜测。
   */
  onPost: (
    text: string,
    kind: BoardKind,
    attachments?: readonly BoardAttachment[],
    mentions?: readonly AgentMention[],
    /** 交付策略：两个成对才带（见 DispatchConfirmBar.policyPayload）。 */
    policy?: ReturnType<typeof policyPayload>,
  ) => void;
  /** 输入框拿到焦点：人准备说话了，这时才值得把会话预热起来。 */
  onWarm?: () => void;
  posting: boolean;
  postError: string | null;
  error: string | null;
  title?: string;
  summary?: string;
  pending?: readonly PendingRecruitRow[];
  /** 等人做决定的两类信号（租约过期 / 未验交付）：triage 条上各占一行。 */
  triage?: readonly CollabTriageSignal[];
  /**
   * 还挂在板上的那个提问 + 抠出来的候选答案：命中它的那一行下面长出选项框。
   * 传空就是不问人（板上一片安静）。
   */
  decision?: { question: string; choices: readonly DecisionChoice[] } | null;
  /** 点了某个候选：按答复写回黑板（顺带唤醒主 Agent）。 */
  onDecide?: (choice: DecisionChoice) => void;
  /** 待批准席位就地批复：批准 = 派生，拒绝 = 只留结论。 */
  onApprovePending?: (item: PendingRecruitRow) => void;
  onRejectPending?: (item: PendingRecruitRow) => void;
  /** 看板 / 任务流里选中的 Agent：他的消息整行高亮（设计稿 .msg[data-target="true"]）。 */
  selectedId?: string | null;
  blockedAuthors?: readonly string[];
  /**
   * 作者 id → 立绘。左栏（CollabStream）用的是 agent.avatar，右侧任务流以前自己用
   * avatarForId(authorId) 现算 —— 同一个人在两边会长得不一样。这里改为由调用方
   * 传同一份 view.agents，缺省才回落到现算（老测试、独立渲染的场景不必都改）。
   */
  avatars?: Readonly<Record<string, CollabAvatar>>;
  /** 点头像旁的名字：在任务流板上打开这个节点。 */
  onPick?: (agentId: string) => void;
  /** 正在跑的席位：输入框上方那行状态条（不在对话流里插行）。 */
  activeAgents?: readonly ActivityAgent[];
  /** 刚发出、主 Agent 还没产出可见活动的那一段：状态条先给一句「已交给 X」。 */
  handoff?: ActivityHandoff | null;
  /** 派发进度阶段（A 唤醒 / B 拆解 / C 认领）：有它就画阶段条，只剩「已交给」才用 handoff。 */
  progress?: ProgressStrip | null;
  /**
   * 这一轮的计划步骤（3/6 · 正在接入进度条）。
   *
   * 人问「卡住了吗」时想看的就是这一条：协作流只有「最终回复」，模型每轮要十几次
   * 往返，中间那几分钟界面上没有任何可核对的东西。计划本来就有，只是没摆到这儿。
   */
  plan?: PlanStrip | null;
  /** 交付清单（拆解结果）：左侧那张可折叠清单的数据源。 */
  tasks?: readonly CollabTask[];
  /** Host 侧排队条数（follow-up queue）：消息没丢，它排在主 Agent 这一轮之后。 */
  queued?: number;
  /** 中断某一轮。不给就只显示状态、不给停止按钮。 */
  onStopAgent?: (agentId: string) => void;
  /** 工作区锁在别人手里：派活按钮置灰，并把原因挂在 title 上。 */
  readOnly?: boolean;
  readOnlyReason?: string | undefined;
  /** 已被点名关闭的决策 key → 关闭它的 seq（见 lib/collab/decision-key.ts 的 resolvedKeys）。 */
  closedDecisionKeys?: Record<string, number> | undefined;
  /** 派发状态：写板后唤醒主 Agent 的进度 / 失败原因。 */
  notice?: string | null;
  /* busy = 派发中（琥珀呼吸点），见 TriageBar 的 noticeTone。 */
  noticeTone?: "info" | "busy" | "error";
  /** 报错原文（折叠进 title）：人要看得出是哪种失败，但不该被整串堆在界面上。 */
  noticeRaw?: string | null;
  /** 失败时的下一步（例如冷会话：切回单 Agent 完成信任）。 */
  noticeAction?: { label: string; onClick: () => void } | undefined;
  /** 仓库根：人审门的批复要按 cwd 落到对应项目的 .pi 上。 */
  cwd?: string | null;
  /** 会话 id：批复要写进这块黑板，别人才看得到"谁批的"。 */
  sessionId?: string | null;
  /**
   * 现场记忆的键（标签 key）。
   *
   * 不用 sessionId：新标签在建会话前是 null，用它当键会一路落到 EMPTY ——
   * 切回来草稿就没了，正是人说的「切个对话草稿/界面被还原」。
   */
  memoryKey?: string | null;
}) {
  const { t } = useI18n();
  /* 金额一律走这层：中文界面自动换算成人民币并换符号，其余语言保持美元。 */
  const { formatCost } = useCurrency();
  /* 贴底跟随：默认跟着新消息走，人往上划就松开，回到底部自动接上。 */
  const { ref: scrollRef, followIfStuck, scrollToBottom } = useStickToBottom<HTMLDivElement>();
  /**
   * 草稿与输入类型也按会话记住：协作面板切走会卸载，回来后 setText("") 就是
   * 「我刚打的一段话没了」。与 CollabSurface 共用同一份 useCollabUiMemory。
   */
  const [rememberedUi, rememberUi] = useCollabUi(memoryKey ?? sessionId ?? null);
  const [text, setText] = useState(rememberedUi.draft);
  /**
   * 派活策略：默认空 = 未显式声明。
   *
   * 不预先填 canonical + human：填了就等于替人做了那个决定，而这条需求要解决的
   * 恰恰是「默认被静默套用」。空着时界面上写「未显式声明，按默认」，人才知道发生了什么。
   */
  const [policy, setPolicy] = useState<DispatchPolicyDraft>(EMPTY_POLICY);
  const [kind, setKind] = useState<BoardKind>((rememberedUi.kind as BoardKind) || "note");
  /*
   * 贴进来/拖进来的图片与文件：此刻只在内存里压好（图片已重编码成小图），
   * 发送那一刻才落盘（与主对话同一目录 .pi/attachments，见 lib/collab/attachment.ts）
   * —— 粘了不发不该在磁盘上留东西。
   */
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  /**
   * 已选中的 `@` 提及（绑定 id 的 chip）。
   *
   * 不把 `@名字` 塞进正文当文本：名字会重名、会改名、会被归档，纯文本只能靠
   * 字符串去猜收件人，猜错时人在界面上看不出任何异常。这里留 id，正文里插一段
   * 可读的名字，提交时把 id 变成 refs —— 事实与展示分开。
   */
  const [mentions, setMentions] = useState<AgentMention[]>([]);
  /** 正在输入的 `@xxx`（null = 没在选人）。 */
  const [mentionQuery, setMentionQuery] = useState<MentionQuery | null>(null);
  /**
   * 斜杠命令：与单 Agent 输入框共用 hooks/useSlashMenu 的查询与候选。
   *
   * 协作面板以前只有提及（选席位），想用技能只能去单 Agent 那边发一条 ——
   * 而技能恰恰是派活时最需要挂上去的东西。这里补的只是输入层：
   * 选中的技能以 /名字 落在正文里，派发时随消息一起交给主 Agent，
   * Host 那条链路本来就把正文原样当 prompt，不需要额外的命令协议。
   */
  const [caretAt, setCaretAt] = useState(0);
  const slash = useSlashMenu(text, caretAt, cwd);
  const [mentionIndex, setMentionIndex] = useState(0);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  /**
   * 把一条草稿填进输入框（范围卡上的「改范围再派」）。
   *
   * 只填不发：候选范围是机器按相关度猜的，人几乎总要改一改才发。mention 一并清掉 ——
   * 正文里已经写着 `@席位`，再叠一条 ref 只会在黑板上留下两份「这条是给谁的」。
   */
  const prefillDraft = useCallback((draft: string) => {
    setText(draft);
    setMentions([]);
    setMentionQuery(null);
    requestAnimationFrame(() => {
      const node = textareaRef.current;
      if (!node) return;
      node.focus();
      node.setSelectionRange(draft.length, draft.length);
      node.scrollIntoView({ block: "nearest" });
    });
  }, []);
  const [attaching, setAttaching] = useState(false);
  /** 附件落地失败的原因：留着给人看，下一次粘贴自动清掉。 */
  const [attachError, setAttachError] = useState<string | null>(null);
  /** 发送时正在把附件写盘：这期间禁用发送按钮，避免重复提交。 */
  const [committing, setCommitting] = useState(false);
  const [dropping, setDropping] = useState(false);
  /**
   * 缩略图 / 大图预览用的 blob URL。
   *
   * 附件此刻还在内存里（没落盘），只能用 createObjectURL 预览；
   * URL 不会自己释放，附件增删时统一回收，否则贴几十张图会把 blob 全留在内存。
   */
  const [previews, setPreviews] = useState<Record<string, string>>({});
  const previewsRef = useRef<Record<string, string>>({});
  const objectUrls = useRef<string[]>([]);
  /**
   * 大图查看器（待发附件 + 记录里附图共用一个）。
   *
   * 直接复用对话里的 `ImageLightbox`：缩放/平移/旋转/下载/复制/← → 都在里面，
   * 和主聊天同一套手势与快捷键 —— 以前这里是个只有一张 <img> 的原生 dialog，
   * 连放大都做不到，同一张图在两个界面里能做的事完全不同。
   */
  const [viewer, setViewer] = useState<{ images: { src: string; name: string }[]; index: number } | null>(
    null,
  );
  const openViewer = useCallback(
    (images: readonly { src: string; name: string }[], index: number) => {
      if (images.length === 0) return;
      setViewer({ images: [...images], index: Math.max(0, Math.min(index, images.length - 1)) });
    },
    [],
  );
  /** 记录里附图：同一套查看器，单图时 ← → 自然禁用。 */
  const previewRecord = useCallback(
    (images: readonly { src: string; name: string }[], index: number) => openViewer(images, index),
    [openViewer],
  );
  /** 待发附件（还没落盘，只有内存 blob）：整组一起交给查看器。 */
  const previewPending = useCallback(
    (key: string) => {
      const rows = attachments
        .filter((item) => item.kind === "image" && previews[attachKey(item)])
        .map((item) => ({ key: attachKey(item), src: previews[attachKey(item)]!, name: item.name }));
      openViewer(rows, rows.findIndex((row) => row.key === key));
    },
    [attachments, previews, openViewer],
  );

  /** 附件 key：名字 + 字节数，同一张图重复粘贴也不会撞。 */
  const attachKey = (item: PendingAttachment) => item.name + ":" + item.size;

  useEffect(() => {
    const next: Record<string, string> = {};
    for (const item of attachments) {
      if (item.kind !== "image") continue;
      /* 同一张图别重复造 URL：只在还没有预览时创建。 */
      const key = item.name + ":" + item.size;
      const existing = previewsRef.current[key];
      next[key] =
        existing ??
        URL.createObjectURL(new Blob([item.bytes as unknown as BlobPart], { type: item.mimeType }));
      if (!existing) objectUrls.current.push(next[key]);
    }
    const keep = new Set(Object.values(next));
    /* 已经删掉的附件，立即释放它独占的 URL。 */
    for (const url of objectUrls.current) {
      if (!keep.has(url)) URL.revokeObjectURL(url);
    }
    objectUrls.current = objectUrls.current.filter((url) => keep.has(url));
    previewsRef.current = next;
    setPreviews(next);
  }, [attachments]);

  /* 卸载时把剩下的 URL 一并释放（组件卸载后不会再有人 revoke）。 */
  useEffect(
    () => () => {
      for (const url of objectUrls.current) URL.revokeObjectURL(url);
      objectUrls.current = [];
    },
    [],
  );

  /**
   * 选中一位 agent：把正在输入的 `@xxx` 换成 `@名字 `，并记下它的 id。
   *
   * 重复选同一个人只保留一条（避免 refs 里出现两份相同的 assign）。
   * 光标落到插入片段之后，人可以接着写。
   */
  const pickMention = useCallback((agent: CollabAgent) => {
    const caret = textareaRef.current?.selectionStart ?? text.length;
    const active = mentionQueryAt(text, caret);
    const inserted = "@" + agent.name + " ";
    const next = active
      ? text.slice(0, active.start) + inserted + text.slice(caret)
      : text + inserted;
    setText(next);
    setMentions((current) =>
      current.some((row) => row.id === agent.id) ? current : [...current, { id: agent.id, name: agent.name }],
    );
    setMentionQuery(null);
    setMentionIndex(0);
    /* 光标摆到插入片段之后：不这么做会停在原地，接着打字就把 chip 覆盖了。 */
    const at = (active ? active.start : text.length) + inserted.length;
    requestAnimationFrame(() => {
      const node = textareaRef.current;
      if (!node) return;
      node.focus();
      node.setSelectionRange(at, at);
    });
  }, [text, setText]);

  /**
   * 选中一条斜杠命令：内置命令与技能都**插入正文**，不直接执行。
   *
   * 为什么协作面板不执行命令：这里的正文是要写进黑板、再派给主 Agent 的，
   * 在输入框里执行 /clear 这类命令等于绕过黑板改了本地视图，人看不到痕迹。
   * 技能更是必须带在正文里 —— 它本身就是给模型看的一段指令。
   */
  const pickSlash = useCallback((item: SlashCommandItem) => {
    const caret = textareaRef.current?.selectionStart ?? text.length;
    /* 替换/插入规则住在 lib/slash-commands.ts：两个输入框共用一条，且能被单测盯住。 */
    const next = applySlashInsert(text, caret, item.insertText);
    setText(next.text);
    slash.dismiss();
    const at = next.caret;
    requestAnimationFrame(() => {
      const node = textareaRef.current;
      if (!node) return;
      node.focus();
      node.setSelectionRange(at, at);
    });
  }, [text, slash]);

  const takeFiles = useCallback(
    async (files: readonly File[]) => {
      if (files.length === 0) return;
      /**
       * 没有工作区就**不收**附件，而且要当场说清楚。
       *
       * 以前这里是静默 return：图压好了、缩略图也挂上了，发送时 submit 在同一个
       * cwd 判断上早退，附件整批丢掉——人只看到「贴上了」和「没发出去」两件事，
       * 中间没有任何线索（板上那条记录的 attachments 就是 undefined）。
       * 入口堵死比事后报错省事：现在连缩略图都不会出现。
       */
      if (!cwd) {
        setAttachError(t("collab.composer.attachNoWorkspace"));
        return;
      }
      setAttaching(true);
      setAttachError(null);
      const failures: string[] = [];
      try {
        /* 失败原因逐条收集：静默跳过会让人只看到「上传中」闪一下，然后什么都没有。 */
        const added = await toPendingAttachments(files, (failure) => {
          failures.push(failure.name + "：" + failure.reason);
        });
        if (added.length > 0) setAttachments((current) => [...current, ...added].slice(0, BOARD_MAX_ATTACHMENTS));
      } finally {
        setAttaching(false);
        if (failures.length > 0) setAttachError(failures.join("；"));
      }
    },
    /* 压缩阶段不写盘，cwd 只在发送时用到（submit 里读最新值），但空依赖会让 lint 报警。 */
    [cwd, t],
  );

  const blocked = new Set(blockedAuthors ?? []);


  const pendingRows = filter === "pending" ? (pending ?? []) : [];
  const taskRows: readonly CollabTask[] = tasks ?? [];
  /**
   * 拆解清单：每条任务配上「谁接了」。
   *
   * 归属只能从席位的 task 文本里认领（agent.task 是写板时的原话），所以用包含
   * 关系而不是相等 —— 主 Agent 派活时常把任务名连同要求一起写进任务描述。
   * 认不出就是「未认领」，不硬派一个最近的席位给它。
   */
  const decomposed = taskRows
    .filter((task) => !task.dropped)
    .map((task) => {
      const owner = (agents ?? [])
        .filter((agent) => agent.seat !== "parent" && !agent.placeholder)
        .find((agent) => agent.task.includes(task.label));
      return {
        task,
        owner: owner?.name ?? null,
        ownerId: owner?.id ?? null,
        state: task.done ? "done" : owner ? "claimed" : "open",
      };
    });
  const [decompOpen, setDecompOpen] = useState(rememberedUi.decompOpen);
  /* 草稿、类型、清单展开态写回记忆：切标签回来原样在这里。 */
  useEffect(() => {
    rememberUi({ draft: text, kind, decompOpen });
  }, [rememberUi, text, kind, decompOpen]);
  /**
   * triage 条里的「待批准 N」不跟过滤器走：切到「全部」时那些卡不在 DOM 里，
   * 但人仍然该看见「还有 2 张等我批」。真要点过去才算数 —— 所以这里拿全量。
   */
  const waitingPending = (pending ?? []).filter((row) => !row.decision);
  /** 点 triage 第一行：滚到第一张待批卡。卡没渲染（过滤器不是 pending）时不动。 */
  const scrollToFirstPending = useCallback(() => {
    const host = scrollRef.current;
    if (!host) return;
    const target = host.querySelector<HTMLElement>(".rcruit[data-decision=\"pending\"]");
    if (!target) return;
    /* 上一次跳转留下的高亮先撤掉 —— 否则点两次会有两条横线同时亮着。 */
    host.querySelectorAll<HTMLElement>("[data-triage-focus]").forEach((stale) => {
      stale.removeAttribute("data-triage-focus");
    });
    target.scrollIntoView({ block: "center", behavior: "smooth" });
    const card = target.closest<HTMLElement>(".msg");
    if (!card) return;
    card.setAttribute("data-triage-focus", "true");
    /* css 里那句「短促的提示」得有人收尾：1.6s 后自己撤掉，别留常亮横线。 */
    window.setTimeout(() => card.removeAttribute("data-triage-focus"), 1600);
  }, [scrollRef]);
  /**
   * 右栏点节点 → 左栏滚到那个人的最后一条。
   *
   * 选中态本来就共享，但只有高亮没有视线跟随：右栏点一下，那一行可能在屏幕外，
   * 人还是不知道自己选了谁。取最后一个（最新的）而不是第一个。
   */
  useEffect(() => {
    if (!selectedId) return;
    const host = scrollRef.current;
    if (!host) return;
    const rows = host.querySelectorAll<HTMLElement>('[data-agent="' + selectedId.replace(/"/g, '\\"') + '"]');
    rows[rows.length - 1]?.scrollIntoView({ block: "nearest" });
  }, [selectedId, scrollRef]);

  const allItems = groups.flatMap((group) => group.items);
  /**
   * triage 条里那条「未决提问」只在提问还挂在流上时才算未决：
   * 答完之后 decision 这层 prop 还在，但卡片里的 DecisionPrompt 已经不渲染了，
   * 条上再挂着「等你回话」就是假信号。基准与卡片同一个 isOpenQuestion。
   */
  const openQuestion =
    decision && allItems.some((item) => isOpenQuestion(item, decision.question)) ? decision.question : null;
  /*
   * 等人做决定的两类信号由模型层算好（buildView.triage）：租约过期与未验交付。
   * 组件不再自己折叠一遍 —— 那会变成第二份真相，和徽标显示的对不上。
   */
  const triageSignals = triage;
  const items = allItems.filter((item) => itemMatches(item, filter, blocked));
  /**
   * 进行中的主 Agent 正文只画一次。
   *
   * 同一段话有两个来源：buildView 把它放进流水（`stream:<id>`，带 streaming 标记），
   * 末尾那个「进行中气泡」又按 streaming 属性再画一份 —— 逐字相同，人看到的是同一段话
   * 上下各一条，中间还夹着光标。气泡是唯一该留的那一份（它带当前动作与光标），
   * 所以把流水里主 Agent 的那条摘出来，正文交给气泡；子 Agent 的半截记录留在流水里，
   * 气泡只服务主 Agent，摘掉它们会凭空少一条。
   */
  const liveSplit = splitLiveRows(items);
  const liveRow = liveSplit.live;
  const streamItems = liveSplit.rows;
  /** 气泡正文：属性优先（它带动作），属性缺席时用流水里那条兜底。 */
  const liveText = streaming ?? liveRow?.text ?? null;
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
  for (const item of streamItems) {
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
  /**
   * 每一「段」（同一位作者相邻的一串消息）的计量。
   *
   * 不能按 turn 分组：黑板镜像出来的记录根本没有 turn，只有工具行与思考行才有，
   * 于是段首那条 board 记录永远取不到计量 —— 界面上一条都不显示，
   * 看起来像布局坏了，其实是键选错了。按段聚合后，没有 turn 的记录也会被并进
   * 它所在的那一段，账照样算得出来。
   *
   * 这里不用 useMemo：blocks 本身就是每次渲染重建的，缓存一个依赖 items 的派生
   * 并不会少算，只会多一层「缓存里放的是旧段」的风险。
   */
  const segments: number[] = [];
  const segmentItems: CollabStreamItem[][] = [];
  let previousAuthorId: string | null = null;
  for (const block of blocks) {
    const authorId = block.type === "item" ? block.item.authorId : block.group.authorId;
    if (authorId !== previousAuthorId) segmentItems.push([]);
    previousAuthorId = authorId;
    segments.push(segmentItems.length - 1);
    const current = segmentItems[segmentItems.length - 1]!;
    if (block.type === "item") current.push(block.item);
    else current.push(...block.group.items);
  }
  /** 与 blocks 对齐：每个块取自己所在段的那一笔，段首那行因此能显示整段的账。 */
  const meters: SegmentMeter[] = segmentItems.map((list) => meterForItems(list));
  /**
   * 历史账：会话日志里的逐轮用量。
   *
   * activity 只活在 Host 内存里 —— 进程重启或会话被回收之后，历史消息的 usage
   * 就永久是空的，那一页的计量再也不出现（人看到的是「怎么还是不显示」）。
   * 日志派生的 rounds 是持久的，这里按段时间窗把它补回去（只看口径前缀区分本条/本段，
   * 不再额外挂「≈」这种要 hover 才看得懂的符号）。
   */
  const agentsFrame = useSyncExternalStore(agentsFeed.subscribe, agentsFeed.getSnapshot, () => null);
  const usageRounds: readonly UsageRound[] = useMemo(
    () => (sessionId ? (agentsFrame?.usage.find((item) => item.sessionId === sessionId)?.rounds ?? EMPTY_ROUNDS) : EMPTY_ROUNDS),
    [agentsFrame, sessionId],
  );
  /**
   * 每段的起点。段与段之间按「本段第一条 → 下一段第一条」左闭右开切时间：
   * 同一轮被两段同时认领就是双计费，比不显示更难查。
   */
  const segmentFrom: number[] = segmentItems.map((list) =>
    list.reduce((min, item) => (item.at > 0 && item.at < min ? item.at : min), Number.POSITIVE_INFINITY),
  );
  /**
   * 同一份流按「轮」再算一遍：消息头上印的是**这条回复自己那一轮**的账。
   *
   * 按段累加的问题：Director 一段里有十几轮，段首那条消息头就把整段的 token 全背下来
   * （实测 19 次工具 · 334.7K），人拿它跟底部「本会话合计」一比，两个数一样大，
   * 于是看起来总有一个是错的。实际是两个口径：一条回复 vs 一场会话。
   *
   * 不是所有行都有轮次（黑板镜像出来的回复没有 turn），这些行仍回落到段值。
   */
  const turnMeters = meterByTurn(blocks.flatMap((block) => (block.type === "item" ? [block.item] : block.group.items)));
  /**
   * 每段里有几条轮次。
   *
   * 段值要和单轮的数字并排出现在同一列，就必须让人看得出这是"一段"的量：
   * 只写 476.6K / ¥0.0279，读的人会拿它跟下一行的单轮对，然后怀疑其中一个算错。
   */
  const segmentTurns: number[] = segmentItems.map((list) => {
    const turns = new Set<number>();
    for (const item of list) {
      const turn = item.thought?.turn ?? item.turn;
      if (typeof turn === "number") turns.add(turn);
    }
    return turns.size;
  });
  const rows = blocks.length;

  /**
   * 新内容进来时贴底。旧写法无条件滚到底 —— 人正在往上翻历史，来一条消息就被拽回去，
   * 相当于这段历史永远读不完。现在只在自己本来就贴着底部时才滚。
   */
  useEffect(() => {
    followIfStuck();
    // scrollHeight 要等这一帧提交完才准，补一次。
    const raf = requestAnimationFrame(() => followIfStuck());
    return () => cancelAnimationFrame(raf);
  }, [rows, followIfStuck]);

  /* 自己发出的消息必须露出来，哪怕刚才正在翻上面 —— 发完看不到自己那条最费解。
     但平滑滚动在「减少动态效果」下要换成瞬时跳转：跨半屏的位移动画对前庭敏感的人是硬伤害，
     而这里本来也没有「动了更好读」的收益 —— 目标就是那一条。 */
  const focusLatest = () => {
    const reduceMotion =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
    scrollToBottom(!reduceMotion);
  };

  /**
   * 发送：先把内存里的附件落盘，拿到路径再交给黑板。
   * 写盘失败会逐条提示原因，成功的照常发送 —— 一张图写不进去不该拦住整条消息。
   */
  const submit = () => {
    const value = text.trim();
    const blocked = submitBlock({
      text: value,
      attachments: attachments.length,
      posting,
      attaching,
      committing,
      hasWorkspace: Boolean(cwd),
    });
    /* 有附件却没有工作区：附件会整批丢掉。这一句必须点名「附件」，
       否则人只看到一句泛泛的「还没有工作区」，不知道图没跟着走。 */
    if (blocked === "no-workspace") {
      setAttachError(t("collab.composer.attachNoWorkspaceKeep", { count: attachments.length }));
      return;
    }
    if (blocked) return;
    const pending = attachments;
    /*
     * 只发「正文里还留着 `@名字`」的那几条。
     *
     * 两个人人会撞上的场景：选完人又把正文里的 `@Coder` 删掉；或者上一条发给 Coder，
     * 这一条忘了删 chip。照原样发上去，refs 里就多一条谁都没提到的 assign —— 界面上
     * 完全看不出来，收件人却已经被指派了。所以提交时以正文为唯一真相。
     */
    const live = aliveMentions(value, mentions);
    if (pending.length === 0) {
      onPost(value, kind, undefined, live, policyPayload(policy));
      setText("");
      /* 提及跟着正文一起清：留着的话，下一条没 @ 的消息会继续带着上一条的收件人。 */
      setMentions([]);
      focusLatest();
      return;
    }

    void (async () => {
      setCommitting(true);
      const failures: { name: string; reason: string }[] = [];
      try {
        const saved = await commitAttachments(cwd!, pending, (failure) => {
          failures.push({ name: failure.name, reason: failure.reason });
        });
        if (failures.length > 0) {
          /* 全部失败就停在原地，别把人写好的字也一起吞掉。 */
          setAttachError(describeAttachFailures(failures));
          if (saved.length === 0) return;
        }
        onPost(value, kind, saved.length > 0 ? saved : undefined, live, policyPayload(policy));
        /* 清什么、留什么由 postReset 决定：附件没全写进去时正文与提及都得留着。 */
        const reset = postReset({ saved: saved.map((row) => row.path), failures });
        setAttachments((current) =>
          reset.keepAttachmentNames.length === 0
            ? []
            : current.filter((row) => reset.keepAttachmentNames.includes(row.name)),
        );
        if (reset.clearText) {
          setText("");
          setMentions([]);
        }
        focusLatest();
      } finally {
        setCommitting(false);
      }
    })();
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
          <span className="msg-flag" style={{ color: "var(--warn-ink)", background: "var(--warn-bg)" }}>
            {error}
          </span>
        )}
      </header>

      <div ref={scrollRef} className="stream" role="log" aria-live="polite" aria-label={t("collab.stream")}>
        {rows === 0 && pendingRows.length === 0 && !liveText ? (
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
          /**
           * 进行中的半截正文（子 Agent / 主 Agent 都走这条）：
           * 只画正文 + 光标，不画折叠、不计量 —— 它还没有落定，给这些等于给假信息。
           */
          if (item?.streaming) {
            return (
              <article
                key={key}
                className="msg"
                data-agent={authorId}
                data-group="lead"
                data-status="working"
                aria-live="polite"
              >
                <div className="msg-body">
                  <header className="msg-head">
                    <span className="msg-name">{authorName}</span>
                    <span className="msg-role">{t("collab.status.working")}</span>
                  </header>
                  <div className="msg-text is-open">
                    <MarkdownView text={stabilizeStreaming(item.text)} collapseAt={Infinity} />
                    <span aria-hidden="true" className="stream-caret">
                      ▍
                    </span>
                  </div>
                </div>
              </article>
            );
          }
          /**
           * 计量取「轮」优先、段兜底，且工具次数与 token/费用**必须来自同一个对象**：
           * 一处按段、一处按轮会拼出一个不存在的数字组合。
           */
          const rowTurn = item ? (item.thought?.turn ?? item.turn) : undefined;
          const turnMeter =
            typeof rowTurn === "number" ? (turnMeters[authorId + "#" + rowTurn] ?? null) : null;
          const segmentIndex = segments[index]!;
          const liveMeter = turnMeter ?? meters[segmentIndex] ?? null;
          /* 实时上报优先；它空着才用日志轮次按时间窗补（历史消息只有这条路）。 */
          const liveMeterUseful = liveMeter && (liveMeter.tools > 0 || liveMeter.reported) ? liveMeter : null;
          const segmentMeter: SegmentMeter | null = leading
            ? (liveMeterUseful ??
              meterFromRounds(usageRounds, segmentFrom[segmentIndex] ?? 0, segmentFrom[segmentIndex + 1]))
            : null;
          /* 一次工具都没调、也没有上报的那一笔不值得占位。 */
          const meterForThisSegment = segmentMeter;
          /*
           * 能否把 tokens 拆成「缓存 / 实际」：两段都得是真数字。
           * 缺了就整体退回只印总数 —— 只印一半会让人以为剩下那一半不存在。
           */
          const hasSplit =
            !!meterForThisSegment &&
            typeof meterForThisSegment.cacheTokens === "number" &&
            Number.isFinite(meterForThisSegment.cacheTokens) &&
            typeof meterForThisSegment.realTokens === "number" &&
            Number.isFinite(meterForThisSegment.realTokens);
          /* 这一笔是「本轮」还是「本段」：两者数字口径不同，必须在同一行里标出来。 */
          const meterScope: "turn" | "segment" = turnMeter ? "turn" : "segment";
          const segmentTurnCount = segmentTurns[segmentIndex] ?? 0;
          return (
            <article
              key={key}
              className="msg"
              data-target={selectedId === authorId ? "true" : "false"}
              data-agent={authorId}
              data-group={leading ? "lead" : "cont"}
              /* 在跑的人头像外圈呼吸（styles 里 ::after 挂在 .msg-av-frame 上）。 */
              data-status={flagged ? "blocked" : (statusOf?.(authorId) ?? "idle")}
              /*
               * 刚落定的一条闪一下：这是「进行中气泡 → 正式条目」的落点。
               * 判据用「是不是最后一条」而不是比时间戳：新条目挂载时它才是最后一条，
               * 下一条进来它自动转 false，历史条目不会重播。
               */
              data-fresh={index === blocks.length - 1 ? "true" : "false"}
            >
              {leading && (
                <AgentAvatar
                  id={authorId}
                  avatar={avatars?.[authorId] ?? avatarForId(authorId)}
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
                    <span className="msg-flag" style={{ color: "var(--warn-ink)", background: "var(--warn-bg)" }}>
                      阻塞
                    </span>
                  )}
                  {/* 这一段的计量：只在这一段的第一条上出现，且只有真有上报才印。
                      工具与用量同源（lib/collab/usage.ts 的 meterForItems）。 */}
                  {leading && meterForThisSegment ? (
                    <span className="msg-meter" title={t("collab.meter.title")}>
                      {meterForThisSegment.tools > 0 && (
                        <span className="mm-part">{t("collab.meter.tools", { count: String(meterForThisSegment.tools) })}</span>
                      )}
                      {meterForThisSegment.reported && (
                        <>
                          {/* 口径写在同一行：单轮 / 本段 N 轮。只靠 hover title 等于没标。 */}
                          <span className="mm-part">
                            {meterScope === "turn"
                              ? t("collab.meter.turn")
                              : segmentTurnCount > 0
                                ? t("collab.meter.segment", { count: String(segmentTurnCount) })
                                : t("collab.meter.segmentPlain")}
                          </span>
                          {/*
                           * token 那一格：能拆就拆成「缓存 / 实际」，拆不了（老日志、只有 tokens 的
                           * 思考行）就还是只印总数 —— 不许出现空段，也不许印 undefined。
                           * 成本始终只印一个总值，位置不变（拆分只为看清是全价还是折扣）。
                           */}
                          {hasSplit ? (
                            <>
                              <span
                                className="mm-part meter-tok"
                                title="缓存 = 命中缓存的输入（折扣价）；实际 = 全价输入 + 输出"
                              >
                                {`缓存 ${formatTokenCount(meterForThisSegment.cacheTokens as number)}`}
                              </span>
                              <span
                                className="mm-part meter-tok"
                                title="缓存 = 命中缓存的输入（折扣价）；实际 = 全价输入 + 输出"
                              >
                                {`实际 ${formatTokenCount(meterForThisSegment.realTokens as number)}`}
                              </span>
                            </>
                          ) : (
                            <span className="mm-part">{formatTokenCount(meterForThisSegment.tokens)}</span>
                          )}
                          <span className="mm-part">{formatCost({ usd: meterForThisSegment.costUsd, cny: meterForThisSegment.costCny }, 4)}</span>
                        </>
                      )}
                    </span>
                  ) : null}
                  {/* key 徽标跟着这一条走：它属于提问本身，不属于顶栏。 */}
                  <DecisionKeyBadge item={item} closedKeys={closedDecisionKeys} />
                  <time className="msg-time">{clock(at)}</time>
                </header>
                <div className="msg-blocks">
                  {item ? (
                    <>
                      <Block
                        item={item}
                        cwd={cwd}
                        sessionId={sessionId}
                        onPreviewImages={previewRecord}
                        onRepost={(text, kind) => onPost(text, kind)}
                        onPrefillDraft={prefillDraft}
                        posting={posting}
                      />
                      {/* 选项框就长在「我在答哪一条」下面，不用回头翻到输入框自己拼答案。 */}
                      {decision && onDecide && isOpenQuestion(item, decision.question) && (
                        <DecisionPrompt
                          question={decision.question}
                          choices={decision.choices}
                          onDecide={onDecide}
                        />
                      )}
                    </>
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

        {/* C：拆解清单。派发之后主 Agent 拆成几条、谁接了哪条，以前只能去右栏一张张卡里"
            找；这里给一张可折叠的总表，点一行就打开对应席位。 */}
        {decomposed.length > 0 && (
          <section className="decomp" data-open={decompOpen ? "true" : "false"}>
            <button
              type="button"
              className="decomp-head"
              onClick={() => setDecompOpen((open) => !open)}
              aria-expanded={decompOpen}
            >
              <span className="decomp-glyph" aria-hidden="true">
                {decompOpen ? "▾" : "▸"}
              </span>
              <span className="decomp-title">{t("collab.progress.listTitle")}</span>
              {/* 进度条 + 数字：原来只有「4 条任务 · 1 条已交付」一串灰字，扫不出还剩多少。 */}
              <span
                className="decomp-bar"
                aria-hidden="true"
                style={{ "--decomp-done": String(taskRows.length === 0 ? 0 : taskRows.filter((task) => task.done).length / taskRows.length) } as React.CSSProperties}
              >
                <i />
              </span>
              <span className="decomp-count">
                {t("collab.progress.done", {
                  done: String(taskRows.filter((task) => task.done).length),
                  count: String(taskRows.length),
                })}
              </span>
            </button>
            {decompOpen && (
              <ul className="decomp-list">
                {decomposed.map((row) => (
                  <li key={row.task.id} className="decomp-row" data-state={row.state}>
                    {/* 状态用符号 + 颜色两路标：只有文字颜色时，色弱与低对比屏幕上看不出差别。 */}
                    <span className="decomp-mark" aria-hidden="true">
                      {row.state === "done" ? "✓" : row.state === "claimed" ? "●" : "○"}
                    </span>
                    <button
                      type="button"
                      className="decomp-label"
                      onClick={() => row.ownerId && onPick?.(row.ownerId)}
                      title={row.task.label}
                      disabled={!row.ownerId}
                    >
                      {row.task.label}
                    </button>
                    <span className="decomp-owner" data-owner={row.owner ? "true" : "false"}>
                      {row.owner ? <span className="decomp-av" aria-hidden="true">{row.owner.slice(0, 1)}</span> : null}
                      {row.owner ?? t("collab.progress.ownerEmpty")}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}

        {pendingRows.map((row) => (
          <article
            key={row.id}
            className="msg"
            data-target={selectedId === row.id ? "true" : "false"}
            data-agent={row.id}
          >
            <span className="msg-body">
              <div className="rcruit" data-decision={row.decision ?? "pending"}>
                <div className="rc-top">
                  <span className="rc-glyph" aria-hidden="true">
                    +
                  </span>
                  <span className="rc-id">{row.name}</span>
                  <span className="rc-chip" data-decision={row.decision ?? "pending"}>
                    {row.decision === "approved"
                      ? t("collab.recruit.approved")
                      : row.decision === "rejected"
                        ? t("collab.recruit.rejected")
                        : t("collab.recruit.pending")}
                  </span>
                </div>
                <p className="rc-reason">{row.task}</p>
              </div>
              {/* 待批准就地给两个按钮：批准/拒绝都能点，不用挪到右栏那排节点里找。 */}
              {!row.decision && (onApprovePending || onRejectPending) && (
                <DecisionPrompt
                  question={row.task}
                  choices={[
                    { id: "approve", label: t("collab.recruit.approve") },
                    { id: "reject", label: t("collab.recruit.reject") },
                  ]}
                  onDecide={(choice) => {
                    if (choice.id === "approve") onApprovePending?.(row);
                    else onRejectPending?.(row);
                  }}
                />
              )}
            </span>
          </article>
        ))}

        {/*
         * 进行中气泡：这一轮还没落板时，把末尾一段按流式样子先画出来。
         * 只在「有人真的在说」时出现，落板即撤（Host 清 streaming + 这里判 running）。
         * 不复用 StreamLine：那条路径带折叠/展开状态，半截文本会让折叠开合抖动。
         */}
        {liveText ? (
          <article
            className="msg"
            data-agent="streaming"
            data-group="lead"
            data-status="working"
            aria-live="polite"
          >
            <div className="msg-body">
              <header className="msg-head">
                <span className="msg-name">{liveRow?.authorName ?? title}</span>
                <span className="msg-role">{streamingAction ?? t("collab.status.working")}</span>
              </header>
              <div className="msg-text is-open">
                <MarkdownView text={stabilizeStreaming(liveText)} collapseAt={Infinity} />
                <span aria-hidden="true" className="stream-caret">
                  ▍
                </span>
              </div>
            </div>
          </article>
        ) : null}
      </div>

      {/* 状态条贴在输入框上沿：人在打字时最先看到「还在跑 / 卡住了」。 */}
      <ActivityBar
        agents={activeAgents ?? []}
        handoff={handoff ?? null}
        progress={progress ?? null}
        plan={plan ?? null}
        queued={queued ?? 0}
        {...(onStopAgent ? { onStop: onStopAgent } : {})}
        {...(onPick ? { onFocusAgent: onPick } : {})}
      />

      {/* 入口聚合：三类「等我拍板」的信号收成一条概览。零信号时它自己返回 null。
          卡片里的 DecisionPrompt 全部保留 —— 这里只做导航，不替卡片做决定。 */}
      <TriageBar
        pending={waitingPending}
        question={openQuestion}
        signals={triageSignals}
        notice={notice ?? null}
        noticeTone={noticeTone}
        {...(noticeAction ? { noticeAction } : {})}
        {...(pendingRows.length > 0 ? { onScrollToPending: scrollToFirstPending } : {})}
      />

      <form
        className="composer"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <div className="composer-box">
          {/* 候选浮层贴在输入框上沿：它属于输入行为，不属于消息流。 */}
          {/* 提及与斜杠互斥显示：两条浮层同时挂着会互相盖住，也争同一组方向键。 */}
          {!mentionQuery && slash.open && (
            <SlashPicker
              items={slash.items}
              activeIndex={slash.index}
              onActiveChange={slash.setIndex}
              onPick={pickSlash}
            />
          )}
          {mentionQuery && (
            <AgentMentionPicker
              agents={agents}
              query={mentionQuery.query}
              /* 高亮下标归输入框持有：浮层与键盘是两套事件源，各存一份就会
                 「按 ↓ 屏幕没变化、回车却选了别人」。 */
              activeIndex={mentionIndex}
              onActiveChange={setMentionIndex}
              onPick={pickMention}
            />
          )}
          <textarea
            ref={textareaRef}
            value={text}
            onChange={(event) => {
              const next = event.target.value;
              setText(next);
              const caret = event.target.selectionStart ?? next.length;
              setCaretAt(caret);
              /* 光标刚打过 `@` 就必须出候选：等着别的信号（比如 onKeyUp）会慢一拍，
                 人已经开始打字了浮层才出现。 */
              setMentionQuery(mentionQueryAt(next, caret));
            }}
            onFocus={() => onWarm?.()}
            onBlur={() => setMentionQuery(null)}
            /*
             * 截图 / 复制图片直接 Ctrl+V。
             *
             * 光看 data.files 是不够的：复制网页图片时 Chromium 只给一个 image/* blob，
             * files 与 file 项都为空 —— 老实现命中不到，事件照常落进 textarea，
             * 人就在对话框里看到一串「无意义的字符」，而图根本没进去。
             * 所以：只要剪贴板里有图就拦下这次粘贴，把图交给附件。
             */
            onPaste={(event) => {
              const files = filesFromDataTransfer(event.clipboardData);
              if (files.length > 0) {
                event.preventDefault();
                void takeFiles(files);
                return;
              }
              if (!clipboardHasImage(event.clipboardData)) return;
              event.preventDefault();
              void (async () => {
                const image = await imageFromClipboard(event.clipboardData);
                if (image) await takeFiles([image]);
                else setAttachError(t("collab.composer.pasteImageFailed"));
              })();
            }}
            onDragOver={(event) => {
              if (!hasFileDrag(event.dataTransfer)) return;
              event.preventDefault();
              setDropping(true);
            }}
            onDragLeave={() => setDropping(false)}
            onDrop={(event) => {
              if (!hasFileDrag(event.dataTransfer)) return;
              event.preventDefault();
              setDropping(false);
              void takeFiles(filesFromDataTransfer(event.dataTransfer));
            }}
            onKeyDown={(event) => {
              /* 候选浮层开着时，方向键/回车/Tab/Esc 先归浮层：否则回车会直接发送，
                 人还在选人就发出去了。 */
              /* 斜杠浮层开着时，方向键/回车/Tab/Esc 先归浮层：否则回车会直接发送。 */
              if (!mentionQuery && slash.open) {
                if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                  event.preventDefault();
                  slash.move(event.key === "ArrowDown" ? 1 : -1);
                  return;
                }
                if (event.key === "Enter" || event.key === "Tab") {
                  event.preventDefault();
                  const item = slash.items[Math.min(slash.index, slash.items.length - 1)];
                  if (item) pickSlash(item);
                  return;
                }
                if (event.key === "Escape") {
                  event.preventDefault();
                  slash.dismiss();
                  return;
                }
              }
              if (mentionQuery) {
                const candidates = filterMentionCandidates(agents, mentionQuery.query).slice(0, 8);
                if (candidates.length > 0) {
                  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                    event.preventDefault();
                    const delta = event.key === "ArrowDown" ? 1 : -1;
                    setMentionIndex((index) => moveMentionCursor(index, delta, candidates.length));
                    return;
                  }
                  if (event.key === "Enter" || event.key === "Tab") {
                    event.preventDefault();
                    pickMention(candidates[Math.min(mentionIndex, candidates.length - 1)]!);
                    return;
                  }
                }
                if (event.key === "Escape") {
                  event.preventDefault();
                  setMentionQuery(null);
                  return;
                }
              }
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                submit();
              }
            }}
            rows={2}
            placeholder={(queued ?? 0) > 0 ? t("collab.composer.queued", { count: String(queued) }) : t("collab.composer.placeholder")}
            aria-label={t("collab.composer.placeholder")}
            data-dropping={dropping ? "true" : undefined}
          />
          {(attachments.length > 0 || attaching || attachError) && (
            <ul className="attach-list" aria-label={t("collab.composer.attachments")}>
              {attachments.map((item) => {
                const key = attachKey(item);
                const preview = previews[key];
                return (
                  <li key={key} className="attach-chip" data-kind={item.kind}>
                    {/* 图片给缩略图：点了进查看器（与记录里附图、主聊天同一套）。 */}
                    {preview && (
                      <button
                        type="button"
                        className="attach-thumb"
                        onClick={() => previewPending(key)}
                        aria-label={t("collab.composer.previewAttachment")}
                        title={item.name}
                      >
                        {/* 本地 blob，不走 next/image 优化。 */}
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img src={preview} alt={item.name} />
                      </button>
                    )}
                    <span className="attach-name" title={item.name}>
                      {item.kind === "image" ? "" : "▤ "}
                      {item.name}
                      <span className="attach-size">{Math.max(1, Math.round(item.size / 1024))} KB</span>
                    </span>
                    <button
                      type="button"
                      className="attach-remove"
                      aria-label={t("collab.composer.removeAttachment")}
                      title={t("collab.composer.removeAttachment")}
                      onClick={() =>
                        setAttachments((current) => current.filter((row) => attachKey(row) !== key))
                      }
                    >
                      ×
                    </button>
                  </li>
                );
              })}
              {attaching && <li className="attach-chip" data-kind="file">{t("collab.composer.attaching")}</li>}
              {attachError && (
                <li className="attach-chip" data-kind="error" role="alert" title={attachError}>
                  ⚠ {attachError}
                </li>
              )}
            </ul>
          )}
          {/*
            大图预览：复用对话里的 ImageLightbox（portal 到 body，Esc / 点背景关闭）。
            缩略图太小，人得能看清自己贴的是哪张，还要能放大、旋转、复制。
          */}
          {viewer && (
            <ImageLightbox
              images={viewer.images.map((image) => ({
                data: "",
                /* 查看器用 MIME 推下载扩展名；附件名带扩展名，直接读它。 */
                mimeType: mimeForName(image.name),
                previewUrl: image.src,
              }))}
              index={viewer.index}
              onIndexChange={(index) => setViewer((current) => (current ? { ...current, index } : current))}
              onClose={() => setViewer(null)}
            />
          )}
          <div className="composer-row">
            <div className="seg seg-xs" role="group" aria-label={t("collab.composer.hint")}>
              {/* 交付 / 答复也放在这里：gate 的三条件（交付物、未决提问）必须能从面板闭合，
                  否则只能等 Agent 有 board 工具时才能推进。 */}
              {(["note", "claim", "question", "artifact", "answer"] as const).map((option) => (
                <button key={option} type="button" onClick={() => setKind(option)} aria-pressed={kind === option}>
                  {t(KIND_KEY[option])}
                </button>
              ))}
            </div>
            {/* 派活策略与任务书检查住在同一条工具行里：展开是浮层，不再把输入框顶高。 */}
            <DispatchConfirmBar
              draft={policy}
              onChange={setPolicy}
              brief={text}
              onRewrite={(next) => setText(next)}
              readOnly={readOnly}
              disabled={posting || committing}
            />
            {/*
              错误只在这里出现一次。

              以前 postError 与 notice 各占一行、TriageBar 再复述一遍 —— 一次 503
              在屏幕上变成三段几乎一样的红字，人只看出"报错了"，看不出该点哪个。
              现在：写板失败归 postError，派发失败归 notice，两者互斥（有其一即可）。
            */}
            {(postError || notice) && (
              <span
                className="composer-hint"
                role="status"
                title={noticeRaw ?? undefined}
                style={noticeTone === "error" ? { color: "#B42318" } : undefined}
              >
                {postError ?? notice}
                {noticeAction && (
                  <button type="button" className="composer-hint" style={{ marginLeft: 6, textDecoration: "underline" }} onClick={noticeAction.onClick}>
                    {noticeAction.label}
                  </button>
                )}
              </span>
            )}

            {/*
              有 Agent 在跑时按钮是「派活」，不是「插入引导」。

              以前变「插入引导」（steer）等于暗示：这条会挤进正在跑的那一轮。
              但人真正的诉求常常是「再派一件」，而且 steer 与排队是两种完全不同的
              语义 —— 一个插进当前轮，一个等本轮结束。按钮必须说清是哪一种，
              否则人只能靠试。忙碌本身由输入框上方的 ActivityBar 负责，不靠锁按钮。
            */}
            <button
              type="submit"
              className="btn-send"
              data-busy={activeAgents && activeAgents.length > 0 ? "true" : "false"}
              title={readOnly ? readOnlyReason : undefined}
              disabled={
                readOnly ||
                posting ||
                attaching ||
                committing ||
                (text.trim().length === 0 && attachments.length === 0)
              }
            >
              {posting
                ? t("collab.composer.sending")
                : noticeTone === "error"
                  ? t("collab.composer.send")
                  : activeAgents && activeAgents.length > 0
                    ? t("collab.composer.dispatch")
                    : t("collab.composer.send")}
            </button>
          </div>
        </div>
      </form>
    </section>
  );
}

export type { FilterId };
