/**
 * 「这条乐观气泡对应 pi 的哪条 user 消息」—— 回显对账队列。
 *
 * 界面先画一条 `你`（带 clientMessageId），pi 落盘后才回 `message_end(role: "user")`。
 * 两者必须合成一条，否则同一句话出现两次。
 *
 * 以前只有**文本**这一个凭据，而且客户端那条队列会被会话重载/切换清空（新会话首发的
 * 必经路径），于是回显一到就被当成新消息追加。现在两条腿走路：
 *   1. Host 在 prompt/steer 时记住 clientMessageId，回显事件里原样带回（主凭据，
 *      与文本规范化、重载时机都无关）；
 *   2. 文本匹配只在 id 丢了时兜底（老 Host / 已被 TTL 清理）。
 *
 * 队列带 TTL：被 backstop 拒收或用户中途 abort 的发送永远不会有回显，不清就会
 * 拿过期 id 去对账后来的同文本消息。
 */
import { normalizeUserTextForMatch } from "./image-dimension-note.ts";

export interface PendingUserEcho {
  id: string;
  message: string;
  sentAt: number;
}

/** 一条 prompt/steer 从发出到回显最多等这么久（队列/长回合都要算进去）。 */
export const PENDING_USER_ECHO_TTL_MS = 10 * 60_000;

/** 用户消息的纯文本部分（图片块没有文本，pi 的坐标说明在 text 块里）。 */
export function userContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (block): block is { type: "text"; text: string } =>
        !!block &&
        typeof block === "object" &&
        (block as { type?: unknown }).type === "text" &&
        typeof (block as { text?: unknown }).text === "string"
    )
    .map((block) => block.text)
    .join("\n");
}

/** 丢掉过期条目（没有回显的发送不会永远占位）。 */
export function prunePendingUserEchoes<T extends PendingUserEcho>(
  queue: readonly T[],
  now: number = Date.now(),
  ttlMs: number = PENDING_USER_ECHO_TTL_MS
): T[] {
  return queue.filter((item) => now - item.sentAt < ttlMs);
}

/** 记一条待对账的发送（同 id 重复登记视为同一条）。 */
export function addPendingUserEcho(
  queue: readonly PendingUserEcho[],
  item: { id: string; message: string },
  now: number = Date.now()
): PendingUserEcho[] {
  const next = prunePendingUserEchoes(queue, now).filter((entry) => entry.id !== item.id);
  next.push({ id: item.id, message: item.message, sentAt: now });
  return next;
}

/**
 * 找这条回显对应的待对账条目：**id 优先**，文本兜底（先把图片坐标说明抹掉再比）。
 * 返回 index = -1 表示这条回显不属于任何乐观气泡。
 */
export function matchPendingUserEcho(
  queue: readonly PendingUserEcho[],
  input: { id?: string | null; text?: string | null }
): { id: string | null; index: number } {
  if (input.id) {
    const index = queue.findIndex((entry) => entry.id === input.id);
    if (index !== -1) return { id: queue[index].id, index };
  }
  const text = normalizeUserTextForMatch(input.text ?? "");
  if (!text) {
    /**
     * 纯图片发送没有文本可比（pi 的坐标说明也会被 normalize 抹成空串）。以前这里直接
     * 返回「认领失败」，于是那条发送永远等不到回执、永远挂在「投递中…」。退化成
     * FIFO：只认领「同样没有文本」的第一条，本来就没法按内容区分，先发先认。
     */
    const index = queue.findIndex(
      (entry) => normalizeUserTextForMatch(entry.message) === ""
    );
    return index === -1 ? { id: null, index: -1 } : { id: queue[index].id, index };
  }
  const index = queue.findIndex(
    (entry) => normalizeUserTextForMatch(entry.message) === text
  );
  return index === -1 ? { id: null, index: -1 } : { id: queue[index].id, index };
}

/**
 * 「这条发送到底进没进会话」的判据。
 *
 * 回显（`message_end` + role:user）是唯一的落地证据。没有回显的发送必须让用户看见，
 * 否则气泡永远停在「投递中…」—— pi 的 `steer()` 只是把消息推给它自己的 steering
 * 队列，要等**这一轮走到 turn 边界**才落盘；abort 会把整队丢掉，卡死的那一轮则永远
 * 走不到边界。两档阈值：
 *   - 宿主已经空闲：prompt 的回显本该是毫秒级的事，超一点就能判死；
 *   - 这一轮还在跑：steer 要等 turn 边界，长任务可能等几分钟，给足再判。
 */
export const ECHO_GONE_IDLE_MS = 20_000;
export const ECHO_GONE_RUNNING_MS = 5 * 60_000;

export interface EchoUndeliveredInput {
  now: number;
  /** 宿主这一轮是否还在跑（还在跑 = steer 可能只是排队等 turn 边界）。 */
  running: boolean;
  idleMs?: number;
  runningMs?: number;
}

export function isEchoUndelivered(
  item: PendingUserEcho,
  input: EchoUndeliveredInput
): boolean {
  const limit = input.running
    ? input.runningMs ?? ECHO_GONE_RUNNING_MS
    : input.idleMs ?? ECHO_GONE_IDLE_MS;
  return input.now - item.sentAt >= limit;
}

/** 队列里已经等到超时、却始终没有回显的发送（宿主与界面共用同一套判据）。 */
export function undeliveredEchoes<T extends PendingUserEcho>(
  queue: readonly T[],
  input: EchoUndeliveredInput
): T[] {
  return queue.filter((item) => isEchoUndelivered(item, input));
}
