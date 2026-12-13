import type { TranscriptTurnView } from "@/components/Transcript";

/**
 * PiForge 的对话数据 → T3 Code 的行模型。
 *
 * 为什么要有这一层：T3 的 `MessagesTimeline` 吃的是 `TimelineRow[]`（user / assistant /
 * work / work-live / thinking / work-toggle …），PiForge 吃的是 `TranscriptTurnView[]`，
 * 每条 assistant 消息内部还是 `blocks` 数组。两边的「一行」粒度根本不同：
 * T3 把「思考 + 工具」压成一条可折叠的 work 分组行，PiForge 是每块一个卡片。
 * 没有这层，搬过来的 T3 组件只能吃假数据。
 *
 * 设计取舍：
 *   - 只实现真实存在的行：user / assistant / work。T3 的 work-live、work-toggle、
 *     proposed-plan、html-render 依赖它的运行时状态，等真用到再补。
 *   - 不引入 T3 的 contracts 类型（`@t3tools/contracts`），这里重新声明最小形态：
 *     字段名与 T3 对齐，字段集只留渲染用得上的。多声明一个字段 = 多一处永远对不上的映射。
 *   - 纯函数、无 React、无时钟：`working` 那种「还在跑」的活状态由调用方另外喂，
 *     否则这里就得知道 Date.now()，测试立刻变成时刻依赖。
 */

/** T3 `WorkLogEntry` 的最小可用形态。 */
export interface T3WorkEntry {
  /** 稳定的 React key：优先用 toolCallId，思考段用「消息序号:块序号」。 */
  readonly id: string;
  readonly kind: "thought" | "tool";
  /** 工具名（`bash` / `codemode`…）；思考段没有。 */
  readonly label?: string;
  /** 一行的动作摘要：工具参数压成一行，思考段是首句。 */
  readonly detail?: string;
  /** 工具结果决定；思考段恒为 `done`。 */
  readonly status?: "running" | "done" | "failed";
  readonly durationMs?: number;
  /** 工具入参（格式化 JSON，已截断）：行展开后要能看到「到底传了什么」。 */
  readonly input?: string;
  /** 命令类工具的原始命令行：展开体里要的是它，不是那圈 JSON。 */
  readonly command?: string;
  /** 编辑类工具的前后文本：展开体里画成 diff，而不是把 oldString/newString 原样扔出来。 */
  readonly edit?: { readonly oldText: string; readonly newText: string };
  /** 工具输出正文（text 块拼接，含错误文本，已截断）。 */
  readonly output?: string;
  /** 思考段全文：折叠时只显示首行，展开后要看全。 */
  readonly text?: string;
}

export type T3TimelineRow =
  | {
      readonly kind: "user";
      readonly id: string;
      readonly createdAt?: number;
      readonly text: string;
      readonly images: readonly string[];
      /** 对应 `messages[messageIndex]`：分支/重试要拿它换会话 entryId。 */
      readonly messageIndex: number;
      /** 看门狗 / 强制跳过注入的消息：用户没亲手打过，渲染成灰卡片。 */
      readonly systemNote?: boolean;
    }
  | {
      readonly kind: "assistant";
      readonly id: string;
      readonly createdAt?: number;
      readonly text: string;
      readonly images: readonly string[];
      readonly messageIndex: number;
    }
  | {
      readonly kind: "work";
      readonly id: string;
      readonly createdAt?: number;
      readonly entries: readonly T3WorkEntry[];
      readonly messageIndex: number;
    };

/** 思考 / 工具摘要最多这么长：T3 的 work 行是一行，超了就在视觉上折成省略号。 */
const DETAIL_MAX = 140;
/** 展开体的上限。工具输出可以几十 MB，行里只给人看开头（完整内容归工具面板）。 */
const BODY_MAX = 4000;

/**
 * 工具参数压成一行。取第一个字符串参数就够——T3 的行里显示的就是
 * `await tools.write({ path: "…" })` 这种“动作 + 第一个参数”。
 */
export function summarizeToolInput(input: unknown): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const record = input as Record<string, unknown>;
  for (const key of ["command", "path", "query", "url", "pattern"]) {
    const value = record[key];
    if (typeof value === "string" && value.length > 0) return clip(value);
  }
  const firstString = Object.values(record).find(
    (value): value is string => typeof value === "string" && value.length > 0,
  );
  return firstString ? clip(firstString) : undefined;
}

function clip(text: string): string {
  const oneLine = text.replace(/\s+/gu, " ").trim();
  return oneLine.length > DETAIL_MAX ? `${oneLine.slice(0, DETAIL_MAX - 1)}…` : oneLine;
}

function clipBody(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > BODY_MAX ? `${trimmed.slice(0, BODY_MAX)}\n…（已截断）` : trimmed;
}

/** 工具入参：紧凑 JSON，太长的字符串字面量也要截，否则一行 json 能把展开体撑成一面墙。 */
function formatToolInput(input: unknown): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  if (Object.keys(input as Record<string, unknown>).length === 0) return undefined;
  try {
    return clipBody(JSON.stringify(input, null, 2));
  } catch {
    return undefined;
  }
}

/** 编辑类工具的入参：pi 的 edit 用 oldString/newString（也见过下划线写法）。 */
function readEdit(input: unknown): { oldText: string; newText: string } | undefined {
  if (!input || typeof input !== "object") return undefined;
  const record = input as Record<string, unknown>;
  const oldText = record.oldString ?? record.old_string ?? record.oldText;
  const newText = record.newString ?? record.new_string ?? record.newText;
  if (typeof oldText !== "string" || typeof newText !== "string") return undefined;
  return { oldText, newText };
}

/** 工具结果里的正文：只取 text 块（图片/结构化 details 走各自主渲染）。 */
function resultBody(result: { content?: unknown } | undefined): string | undefined {
  if (!result || !Array.isArray(result.content)) return undefined;
  const text = result.content
    .filter((block): block is { type: "text"; text: string } =>
      Boolean(block) && typeof block === "object" && (block as { type?: unknown }).type === "text",
    )
    .map((block) => block.text)
    .join("\n");
  return text.trim().length > 0 ? clipBody(text) : undefined;
}

/**
 * 一轮 assistant 消息 → 一串行。
 *
 * 规则（和 T3 的 `deriveMessagesTimelineRows` 同构）：连续的思考/工具块合成一条 `work` 行，
 * 遇到正文就断——正文是 assistant 行，前后各挂一条 work 行。这样「工具跑完说了句话」
 * 在时间线上不会缩成一行，也不会把正文埋进折叠区。
 */
function assistantRows(turn: TranscriptTurnView): T3TimelineRow[] {
  const rows: T3TimelineRow[] = [];
  let work: T3WorkEntry[] = [];
  let text = "";
  let images: string[] = [];

  const flushWork = () => {
    if (work.length === 0) return;
    rows.push({
      kind: "work",
      id: `${turn.messageIndex}:work:${work[0]!.id}`,
      ...(turn.timestamp === undefined ? {} : { createdAt: turn.timestamp }),
      entries: work,
      messageIndex: turn.messageIndex,
    });
    work = [];
  };
  const flushText = () => {
    if (text.length === 0 && images.length === 0) return;
    rows.push({
      kind: "assistant",
      id: `${turn.messageIndex}:text:${rows.length}`,
      ...(turn.timestamp === undefined ? {} : { createdAt: turn.timestamp }),
      text: text.trim(),
      images,
      messageIndex: turn.messageIndex,
    });
    text = "";
    images = [];
  };

  turn.blocks.forEach((block, index) => {
    switch (block.kind) {
      case "thinking":
        flushText();
        work.push({
          id: `${turn.messageIndex}:${index}`,
          kind: "thought",
          detail: clip(block.text),
          text: clipBody(block.text),
        });
        break;
      case "tool": {
        flushText();
        const result = block.result;
        work.push({
          id: block.toolCallId ?? `${turn.messageIndex}:${index}`,
          kind: "tool",
          label: block.name,
          ...(summarizeToolInput(block.input) ? { detail: summarizeToolInput(block.input) } : {}),
          status: !result ? "running" : result.isError ? "failed" : "done",
          ...(result?.durationMs === undefined ? {} : { durationMs: result.durationMs }),
          ...(formatToolInput(block.input) ? { input: formatToolInput(block.input) } : {}),
          ...(readEdit(block.input) ? { edit: readEdit(block.input) } : {}),
          ...(typeof (block.input as { command?: unknown }).command === "string"
            ? { command: clipBody((block.input as { command: string }).command) }
            : {}),
          ...(resultBody(result) ? { output: resultBody(result) } : {}),
        });
        break;
      }
      case "text":
        flushWork();
        text += block.text;
        break;
      case "image":
        flushWork();
        images = [...images, block.src];
        break;
    }
  });
  flushWork();
  flushText();
  return rows;
}

/**
 * 全部轮次 → T3 的时间线行。
 *
 * `systemNote` 的 user 消息照常输出（调用方决定要不要灰显）——丢掉它等于删掉一句
 * 真实发生在会话里的话，回溯时对不上。
 */
export function toT3TimelineRows(turns: readonly TranscriptTurnView[]): T3TimelineRow[] {
  const rows: T3TimelineRow[] = [];
  for (const turn of turns) {
    if (turn.role === "user") {
      rows.push({
        kind: "user",
        id: `user:${turn.messageIndex}`,
        ...(turn.timestamp === undefined ? {} : { createdAt: turn.timestamp }),
        text: turn.text,
        images: turn.images,
        messageIndex: turn.messageIndex,
        ...(turn.systemNote ? { systemNote: true } : {}),
      });
      continue;
    }
    rows.push(...assistantRows(turn));
  }
  return rows;
}
