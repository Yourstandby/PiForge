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
  type StreamBlock,
  shortRef,
  visibleRefs,
  type CollabStreamItem,
  type StreamGroup,
} from "@/lib/collab/model";
import { attachmentHref, mimeForName } from "@/lib/collab/attachment";
import { estimateImageTokens } from "@/lib/image-attachment";
import { formatTokenCount } from "@/lib/token-format";
import { useI18n } from "../I18nProvider";
import { ImageLightbox } from "../chat-input/ImageLightbox";
import { MarkdownView } from "../MarkdownView";
import { AgentAvatar } from "./AgentAvatar";
import { AvatarPicker } from "./AvatarPicker";
import { EvidenceBadges } from "./EvidenceBadges";
import { ToolGroup } from "./ToolGroup";
import { groupAgentTurns, turnExpandedByDefault, turnHeadline, type AgentTurn } from "@/lib/collab/agent-turns";
import { useStickToBottom } from "./useStickToBottom";
import { useElapsed } from "./useElapsed";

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

/* 徽标已抽到 ./EvidenceBadges（右栏交付卡也用它，两处不能各画一套）。 */

const TONE_MARK = { ok: "✓", fail: "✕", running: "◐", info: "·" } as const;

/** 记录正文超过这个字数就不再当"一行流水"画，改走 MarkdownView（中文约两行）。 */
const RECORD_INLINE_MAX = 80;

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
/**
 * 缩略图上看不见的那部分：发给模型的像素尺寸与实际 token。
 *
 * 人问的「显示这么大、实际传进来多少 token」在界面里没有答案：缩略图是
 * 按原图裁的，真正进 prompt 的是压到 ≤1568px/≤1.15MP 的那份。这两个数
 * 在落盘时就随附件记下了（BoardAttachment.width/height），这里只做展示。
 * 没有尺寸的老附件（升级前贴的）不猜，宁可不显示也不报假数字。
 */
function attachTokenLabel(item: BoardAttachment): string | null {
  if (item.kind !== "image" || !item.width || !item.height) return null;
  return formatTokenCount(estimateImageTokens(item.width, item.height)) + " tokens · " + item.width + "×" + item.height;
}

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
              {(() => {
                const label = attachTokenLabel(item);
                return label ? <span className="attachment-meter">{label}</span> : null;
              })()}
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
  /*
   * 秒表只能挂在组件顶部：hooks 不许在后面那串条件分支里调用
   * （rules-of-hooks）。这里只判断"是不是运行中的工具行"，
   * 真正要不要走针交给 useElapsed 自己——不是运行中就立即停表，不挂定时器。
   */
  const live = useElapsed(item.at, item.kind === "tool" && item.tone === "running");
  // 思考卡：默认折叠一行「思考过程 · N 段 · tokens · 费用」，点开看推理原文。
  if (item.thought) {
    const { tokens, cost, turn, ms } = item.thought;
    return (
      <details className="tool think">
        <summary className="think-head">
          <span className="tool-glyph" aria-hidden="true">
            ✧
          </span>
          <span className="tool-name">{t("collab.think.title")}</span>
          {typeof turn === "number" && <span className="tool-args">{t("collab.think.turn", { turn })}</span>}
          {/* 思考时长：这一行以前没有时长，一抬头就与上面的工具行对不上（工具行是 ms/s），
              于是每次思考都会从行里"消失"。ms 由 Host 从 thought_start→thought_end 的
              timestamp 算出，没有就不印，不拿 0 充数。 */}
          {typeof ms === "number" && ms > 0 && (
            <span className="tool-args">{formatToolDuration(ms)}</span>
          )}
          {typeof tokens === "number" && <span className="tool-args">{tokens} tokens</span>}
          {typeof cost === "number" && cost > 0 && <span className="tool-args">¥{cost.toFixed(6)}</span>}
        </summary>
        <p className="think-body">{item.thought.thinking}</p>
      </details>
    );
  }
  if (item.kind === "tool") {
    /*
     * 运行中的那一行没有 durationMs（派生层不再注入 now，见 toolItem 注释），
     * 由这一行自己的秒表补上；跑完的行照旧用派生层算好的定值。
     * 耗时写法与折叠后的组行同一份（formatToolDuration），两处不许各说各的。
     */
    const duration = formatToolDuration(item.durationMs ?? live);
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
  /* 人说的话都穿同一件壳（见 lib/collab/model.ts 的 boardItemShape）：note 已经不会再走到这里，
     留着它等于两套渲染路径。 */
  if (shape === "note") {
    return (
      <>
        {/* 正文与右栏、主对话走同一套 MarkdownView：以前这里把原文塞进 <p>，
            派活正文里的「1. 2. 3.」「改动范围：a、b、c」和反引号路径全变成一堵字墙，
            同一段话在主对话里读得下去、在协作页里读不下去。 */}
        <div className="note" data-tone={noteTone(item.tone)}>
          <MarkdownView text={item.text} />
        </div>
        <AttachmentRow items={item.attachments ?? []} cwd={cwd} />
      </>
    );
  }
  if (shape === "record") {
    /* 一行装得下的记录才留在行内（「改动范围：x.ts」那种）；派活正文常有几百字，
       硬塞进 .record 的 flex 行里会被挤成一长条，所以长的另起一块 MarkdownView。 */
    const long = item.text.length > RECORD_INLINE_MAX;
    return (
      <>
        <div className="record">
          <span className="record-kind">{t(KIND_KEY[kind])}</span>
          {long ? null : <span className="record-text">{item.text}</span>}
          <EvidenceBadges evidence={item.evidence} />
        </div>
        {long && <MarkdownView text={item.text} className="msg-text" />}
        {/* 短记录（claim / task / grant）以前只有一行灰字，贴的图会被吞掉：
            人贴图问"这个怎么改"就是一条 claim，右栏看得见、左栏全丢。
            附件条不挑形状，短记录也要挂在记录行下面。 */}
        <AttachmentRow items={item.attachments ?? []} cwd={cwd} />
      </>
    );
  }
  // answer / question：正文块（.msg-text 现在只是外壳，排版交给 MarkdownView）。
  return (
    <>
      <MarkdownView text={item.text} className="msg-text" />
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

/* ─── 同一作者跨组的折叠条并成一段「run」 ────────────────────────────────────
 *
 * 原来每个组各自是一个 .msg：头像 + 名字行 + 折叠条。同一位 Agent 干十轮，中间只隔
 * 了一两条别人的消息，一屏里就反复出现十次头像与名字 —— 全是「谁」，看不出它在做什么。
 * 这里先把组压成「作者块 / run 块」的序列：同一作者（且中间没有别的作者说话）的续组
 * 不再开头像与名字行，只把 blocks 接在上一条 run 下面。空组（整组只有思考或成功工具、
 * 左侧什么都不画）直接跳过，且不打断连续性 —— 否则一条被滤掉的组会把 run 劈成两段。
 */
/**
 * 一段 blocks 里能画出东西的两种元素：模型给的 StreamBlock（正文 / 工具组），
 * 以及 mergeTurns 后处理插回来的回合段。两种都只走 renderBlocks 一套画法。
 */
type RenderBlock = StreamBlock | Extract<RunBlock, { type: "turn" }>;

type RunBlock =
  | {
      type: "author";
      group: StreamGroup;
      index: number;
      /** 正文块 —— 除 StreamBlock 外还可能是 mergeTurns 插回的回合段。 */
      blocks: RenderBlock[];
      /** 上一「有内容」的组也是同一作者：续组，渲染层不再画头像与名字行。 */
      sameAuthorAsPrev: boolean;
    }
  | {
      type: "run";
      key: string;
      authorId: string;
      authorName: string;
      role: BoardRole;
      status: string;
      blocks: RenderBlock[];
    }
  | {
      /** 回合段：同一作者在 180s 窗内的纯过程条目（lib/collab/agent-turns.ts）。 */
      type: "turn";
      turn: AgentTurn;
    };

/**
 * 组 → 渲染块序列。纯函数：不碰 state，同一份 groups 永远得到同一份结果。
 *
 * 逐组遍历，记「上一组是谁」。quiet 的过滤规则与原先逐组渲染时完全一致（思考行不画、
 * 成功工具不画、失败工具照画）。空组（整组只剩这些）直接跳过，且**不更新** lastAuthor：
 * 一条被滤掉的组不该把一个 Agent 的连续工作劈成两段。
 *
 * 同一作者的续组不新开头像与名字行，只把 blocks 接在上一块（author 或 run）的 blocks
 * 后面 —— 于是十轮工具在流水里只剩一张头像、一个名字。
 */
function buildRuns(groups: readonly StreamGroup[]): Extract<RunBlock, { type: "author" }>[] {
  const out: Extract<RunBlock, { type: "author" }>[] = [];
  /** 上一「有内容」的组是谁；空组不写这里，所以它不打断连续性。 */
  let lastAuthor: string | null = null;
  for (let index = 0; index < groups.length; index++) {
    const group = groups[index]!;
    const quiet = group.items.filter(
      (item) => !item.thought && (item.kind !== "tool" || item.tone === "fail"),
    );
    const blocks = groupActivity(quiet);
    if (blocks.length === 0) continue;
    const prev = out[out.length - 1];
    if (lastAuthor === group.authorId && prev?.type === "author") {
      prev.blocks.push(...blocks);
      continue;
    }
    const sameAuthorAsPrev = lastAuthor === group.authorId;
    lastAuthor = group.authorId;
    out.push({ type: "author", group, index, blocks, sameAuthorAsPrev });
  }
  return out;
}

/* ─── 回合段：把「连续的过程行」压成一段 ─────────────────────────────────────
 *
 * buildRuns 只按作者把这些组串成 run，段内的工具行仍然是一条条铺开的：四个 Agent
 * 并行时，同一个人修文件的二十行被别人的行插在中间，读不出「谁在连续干活」。
 * 这里再加一层后处理：把连续的 author 块里**纯过程**的流式项（kind === "tool" 且
 * 不是思考卡、不带黑板交证）抽出来，按作者喂给 groupAgentTurns，回来的段改写成
 * 一个 { type: "turn" } 块，插回**该段首条在时间线上原本的位置**。
 *
 * 不动的部分：board / recruit 是结论，原位留在时间线上；一段与一段之间的 board
 * 记录因此不会被吸进段里，也不会被段挤走 —— 结论仍然独立成行、一眼扫到。
 */

/** 段里只收纯过程：工具行，不是思考卡，也不带黑板交证的折叠结论。 */
function isProcessItem(item: CollabStreamItem): boolean {
  return item.kind === "tool" && !item.thought && !item.evidence;
}

/** 把一段 block 拆成「过程条目」与「原位保留的条目」，顺序各自不变。 */
function splitProcess(blocks: readonly RenderBlock[]): {
  keep: RenderBlock[];
  process: CollabStreamItem[];
} {
  const keep: RenderBlock[] = [];
  const process: CollabStreamItem[] = [];
  for (const block of blocks) {
    const items = block.type === "item" ? [block.item] : block.type === "turn" ? block.turn.items : block.group.items;
    const taken: RenderBlock[] = [];
    for (const item of items) {
      if (isProcessItem(item)) process.push(item);
      else taken.push({ type: "item", item });
    }
    /* 整组都是过程就整组抽走；留下的按条目重画（原组里已经没有连续工具了）。 */
    if (taken.length === items.length) keep.push(block);
    else if (taken.length > 0) keep.push(...taken);
  }
  return { keep, process };
}

/**
 * 段与段的插入位置：段首那条在时间线上原本扫到的位置。
 *
 * 从段首条目开始往后扫，停在第一条时间更晚的保留条目上（at 相同的算「还在这之前」，
 * 保证同一毫秒里的记录不会被段挤到后面）。扫到尾巴就接在末尾，位置差被钳进 0..n。
 */
function insertAt(keep: readonly RenderBlock[], at: number): number {
  for (let index = 0; index < keep.length; index++) {
    const block = keep[index]!;
    const item = block.type === "item" ? block.item : block.type === "turn" ? block.turn.items[0] : block.group.items[0];
    if (item && item.at > at) return index;
  }
  return keep.length;
}

/**
 * buildRuns 之后的后处理：连续 author 段 → keep 块 + turn 块。
 *
 * 纯函数（不碰 state），同一份 blocks 永远得到同一份结果。
 * 只有一条工具的段不包装：一行套一个框，框比内容还重；那条工具按原样留在原位。
 */
function mergeTurns(blocks: readonly RunBlock[]): RunBlock[] {
  const out: RunBlock[] = [];
  /** 还没落地的连续 author 段：等遇到非 author 块（或末尾）再一次性结算。 */
  let pending: Extract<RunBlock, { type: "author" }>[] = [];

  const flush = () => {
    if (pending.length === 0) return;
    const pendingGroups = pending;
    pending = [];
    let keep: RenderBlock[] = [];
    const process: CollabStreamItem[] = [];
    for (const block of pendingGroups) {
      const split = splitProcess(block.blocks);
      keep.push(...split.keep);
      process.push(...split.process);
    }
    /* 按 authorId 归桶 + 按 180s 窗切段（切段/排序全交给那个纯函数）。 */
    const turns = groupAgentTurns(process).filter((turn) => turn.items.length > 1);
    /* 自后向前插：后面的段先插，前面段的下标就不会被后面的插入顶偏。 */
    for (let index = turns.length - 1; index >= 0; index--) {
      const turn = turns[index]!;
      keep.splice(insertAt(keep, turn.at), 0, { type: "turn", turn });
    }
    /* 保留条目按时间归位：跨组的交错在这里重新排成一条时间线，段落在原位。 */
    const timeOf = (block: RenderBlock) =>
      block.type === "turn" ? block.turn.at : block.type === "item" ? block.item.at : block.group.items[0]!.at;
    keep = keep.sort((a, b) => timeOf(a) - timeOf(b));
    const head = pendingGroups[0]!;
    out.push({ ...head, blocks: keep });
    /* 段尾组的 index 是「这一整段在 groups 里的最后一个」—— 折叠条据此认最新一组。 */
    out[out.length - 1] = {
      ...(out[out.length - 1] as Extract<RunBlock, { type: "author" }>),
      index: pendingGroups.at(-1)!.index,
    };
  };

  for (const block of blocks) {
    if (block.type === "author") {
      pending.push(block);
      continue;
    }
    flush();
    out.push(block);
  }
  flush();
  return out;
}

/** run 块：同作者续组不重画头像与名字行，只留正文列。key 取它的第一个成员组。 */
function makeRun(block: Extract<RunBlock, { type: "author" }>, status: string): RunBlock {
  return {
    type: "run",
    key: block.group.key,
    authorId: block.group.authorId,
    authorName: block.group.authorName,
    role: block.group.role,
    status,
    blocks: block.blocks,
  };
}

/**
 * 回合段：段头一行摘要（工具 ×N · 失败 · 耗时），点开才逐条铺明细。
 *
 * 段头是 button 本身（不是 div + role），aria-expanded / aria-controls 直接挂在它上面；
 * 段体用同一套 ItemLine 画，不另写第二套。有失败的段默认展开 —— 失败不能藏在折叠里。
 */
function AgentTurnBlock({ turn, cwd }: { turn: AgentTurn; cwd?: string | null }) {
  const [open, setOpen] = useState(() => turnExpandedByDefault(turn));
  const bodyId = "agent-turn-" + turn.key.replace(/[^\w-]/g, "-");
  return (
    <div className="agent-turn" data-fail={turn.failed > 0 ? "true" : undefined}>
      <button
        type="button"
        className="agent-turn-head"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => setOpen((value) => !value)}
      >
        <i className="agent-turn-dot" aria-hidden="true" data-fail={turn.failed > 0 ? "true" : undefined} />
        <span>{turnHeadline(turn)}</span>
        <span className="agent-turn-glyph" aria-hidden="true">
          {open ? "▾" : "▸"}
        </span>
      </button>
      {open && (
        <div className="agent-turn-body" id={bodyId}>
          <ToolGroup
            items={turn.items}
            renderItem={(item) => <ItemLine item={item} cwd={cwd} />}
          />
        </div>
      )}
    </div>
  );
}

/** 一组渲染块 → 节点。作者块与 run 块共用同一套画法，不许两处各写一份。 */
function renderBlocks(blocks: readonly RenderBlock[], cwd?: string | null) {
  return blocks.map((block) =>
    block.type === "item" ? (
      <ItemLine key={block.item.id} item={block.item} cwd={cwd} />
    ) : block.type === "turn" ? (
      <AgentTurnBlock key={block.turn.key} turn={block.turn} cwd={cwd} />
    ) : block.group.items.length === 1 ? (
      <ItemLine key={block.group.key} item={block.group.items[0]!} cwd={cwd} />
    ) : (
      <ToolGroup
        key={block.group.key}
        items={block.group.items}
        renderItem={(item) => <ItemLine item={item} cwd={cwd} />}
      />
    ),
  );
}

export function CollabStream({
  groups,
  cwd,
  follow,
  onToggleFollow,
  error,
  onSelectAgent,
  statusOf,
}: {
  groups: readonly StreamGroup[];
  /** 作者 id → 当前状态：只用来给「在跑的人」头加一圈呼吸，没有就不动。 */
  statusOf?: (agentId: string) => string;
  /** 仓库根：附件预览要按它拼 /api/files 路径（缺省时按相对路径直读）。 */
  cwd?: string | null;
  follow: boolean;
  onToggleFollow: () => void;
  error: string | null;
  onSelectAgent: (agentId: string) => void;
}) {
  const { t } = useI18n();
  /**
   * 正在改谁的头像。
   *
   * 立绘由 avatarForId(id) 稳定派生，所以「系统 / 主 Agent 的 agent: 写法」也有脸；
   * 认错了就点头像当场换一张（或上传），覆盖写在本机 localStorage，与抽屉里那套共用。
   */
  const [avatarFor, setAvatarFor] = useState<string | null>(null);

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
        /*
         * 只播新增的那一条，不播整块。
         *
         * 原来 aria-live 挂在滚动容器上：任何一次重渲染（每秒 tick、选人高亮、
         * 折叠某组）都会让读屏把可见区域整段重读。改成容器只声明 aria-live="off"，
         * 由「最新一组」自己带 aria-live="polite" —— 新记录落进最新一组时它才变化，
         * 历史组不参与播报。aria-relevant="additions" 保留，翻历史时不会重读。
         */
        aria-live="off"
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
          mergeTurns(buildRuns(groups)).map((block, index, all) => {
            /*
             * 只有最后一块负责播报：新记录总是落在这里（run 块同理）。
             * 其余块 aria-live="off"，翻历史时读屏不会重读。
             */
            const live = index === all.length - 1 ? "polite" : "off";
            /*
             * 同一作者的续组：不画头像与名字行，并成一段 .msg-run（首行缩进由 CSS
             * 的 padding-left 对齐到头像右侧）。没有头像列，就没有「在跑的人头像呼吸」——
             * 那圈呼吸继续由上一条带头像的块表达，这里只把 status 带到 data-status 上。
             */
            const run: Extract<RunBlock, { type: "run" }> | null =
              block.type === "author" && block.sameAuthorAsPrev
                ? (makeRun(block, statusOf?.(block.group.authorId) ?? "idle") as Extract<
                    RunBlock,
                    { type: "run" }
                  >)
                : block.type === "run"
                  ? block
                  : null;
            if (run) {
              block = run;
              return (
                <article
                  key={block.key}
                  className="msg msg-run"
                  data-target="false"
                  data-agent={block.authorId}
                  data-status={block.status}
                  aria-live={live}
                >
                  <div className="msg-body">
                    <div className="msg-blocks run-blocks" data-user="true">
                      {renderBlocks(block.blocks, cwd)}
                    </div>
                  </div>
                </article>
              );
            }
            const group = (block as Extract<RunBlock, { type: "author" }>).group;
            return (
            <article
              key={group.key}
              className="msg"
              data-target="false"
              data-agent={group.authorId}
              /* 在跑的人头像外圈呼吸靠它（styles 里 ::after 挂在帧上）。 */
              data-status={statusOf?.(group.authorId) ?? "idle"}
              /* 只有最后（最新）一块负责播报：新记录总是落在这里。 */
              aria-live={live}
            >
              <span className="relative shrink-0">
                <button
                  type="button"
                  title={t("collab.avatar.title")}
                  aria-label={t("collab.avatar.title")}
                  aria-expanded={avatarFor === group.authorId}
                  onClick={() =>
                    setAvatarFor((current) => (current === group.authorId ? null : group.authorId))
                  }
                >
                  <AgentAvatar
                    id={group.authorId}
                    avatar={avatarForId(group.authorId)}
                    status="idle"
                    size={26}
                  />
                </button>
                {avatarFor === group.authorId ? (
                  <AvatarPicker id={group.authorId} onClose={() => setAvatarFor(null)} />
                ) : null}
              </span>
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
                {/* 人说的话统一穿成同一种块：左边一条灰引线 + 类型胶囊 + 正文。
                   这条样式本来只长在「任务」这种带类型的记录上（record-kind），人说要全部照它来，
                   于是短消息都套同一个壳；写成长段（换行或超长）仍然落回 markdown 正文。 */}
                <div className="msg-blocks" data-user="true">
                  {/*
                    拆成"正文块 / 工具块对"各自带附件。
                    原先把整组丢进 groupTools 再逐块渲染，附件是无条件挂在正文下面的，
                    而"一条短 note/claim 后面紧跟一串工具调用"是协作流的常态：
                    组里只要有工具，正文那块的渲染结果就不再是唯一子节点，
                    图就跟着丢了。这里按分块边界把附件挂到它真正所属的正文块上。
                    groupTools 的切分不变，左右两栏仍是同一套规则。
                  */}
                  {/* 连续工具调用收成一行摘要，点开才展开（与右栏同一套切分规则）。 */}
                  {renderBlocks((block as Extract<RunBlock, { type: "author" }>).blocks, cwd)}
                </div>
              </div>
            </article>
            );
          })
        )}
      </div>
    </section>
  );
}
