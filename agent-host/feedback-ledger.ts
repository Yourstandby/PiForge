/**
 * 反馈账本 —— 「上一轮为什么没过」里唯一需要跨 run 存活的那部分。
 *
 * 为什么不塞进 `.pi/project.json`：计划是**意图**（人/主脑写的 DAG），账本是**过程**
 * （人打回的话、critic 的 mustFix）。混在一起，一次落盘失败就同时丢掉意图和过程。
 *
 * 为什么消费即清：同一条反馈被重复喂三轮，worker 会围着同一句话转圈；喂过一次还没改对，
 * 说明这条反馈本身不够用，该让下一轮的新证据说话，而不是把旧话再说一遍。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export type FeedbackSource = "human" | "critic" | "verify";

export interface FeedbackNote {
  source: FeedbackSource;
  text: string;
  at: number;
  /** 已经进过派活文本。true 的不会再被读到。 */
  consumed: boolean;
}

export interface FeedbackLedger {
  version: 1;
  /** critic 打回轮次：跨 run 累计，否则每次重开 loop 都能再白拿两轮。 */
  reviewRounds: number;
  notes: FeedbackNote[];
}

/** 一次最多喂几条：再多不是信息更全，是上下文被重复的话占满。 */
export const MAX_PENDING_FEEDBACK = 3;

const TASK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function feedbackLedgerPath(cwd: string, taskId: string): string | null {
  if (!TASK_ID_PATTERN.test(taskId)) return null;
  return join(cwd, ".pi", "tasks", taskId, "feedback.json");
}

function emptyLedger(): FeedbackLedger {
  return { version: 1, reviewRounds: 0, notes: [] };
}

export function readFeedbackLedger(cwd: string, taskId: string): FeedbackLedger {
  const path = feedbackLedgerPath(cwd, taskId);
  if (!path || !existsSync(path)) return emptyLedger();
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<FeedbackLedger>;
    const notes = Array.isArray(raw.notes) ? raw.notes : [];
    return {
      version: 1,
      reviewRounds: typeof raw.reviewRounds === "number" && Number.isFinite(raw.reviewRounds)
        ? Math.max(0, Math.trunc(raw.reviewRounds))
        : 0,
      notes: notes
        .map((note) => ({
          source: (note?.source ?? "human") as FeedbackSource,
          text: String(note?.text ?? "").trim(),
          at: Number(note?.at ?? 0),
          consumed: note?.consumed === true,
        }))
        .filter((note) => note.text.length > 0),
    };
  } catch {
    // 账本是过程数据：坏了就当空账本，不能让它把整个 loop 卡死。
    return emptyLedger();
  }
}

export function writeFeedbackLedger(cwd: string, taskId: string, ledger: FeedbackLedger): void {
  const path = feedbackLedgerPath(cwd, taskId);
  if (!path) return;
  mkdirSync(dirname(path), { recursive: true });
  const temp = path + ".tmp";
  writeFileSync(temp, JSON.stringify(ledger, null, 2) + "\n", "utf8");
  renameSync(temp, path);
}

/** 记一条反馈。同一来源同一句话只留一条（重复喂等于噪声）。 */
export function appendFeedback(
  cwd: string,
  taskId: string,
  note: { source: FeedbackSource; text: string; at?: number },
): FeedbackLedger {
  const text = note.text.trim();
  const ledger = readFeedbackLedger(cwd, taskId);
  if (!text) return ledger;
  const duplicate = ledger.notes.some(
    (item) => item.source === note.source && item.text === text && !item.consumed,
  );
  if (duplicate) return ledger;
  const next: FeedbackLedger = {
    ...ledger,
    notes: [...ledger.notes, { source: note.source, text, at: note.at ?? Date.now(), consumed: false }],
  };
  writeFeedbackLedger(cwd, taskId, next);
  return next;
}

/** 还没喂过的反馈，按时间顺序，最多 MAX_PENDING_FEEDBACK 条。 */
export function pendingFeedback(cwd: string, taskId: string): FeedbackNote[] {
  return readFeedbackLedger(cwd, taskId)
    .notes.filter((note) => !note.consumed)
    .slice(-MAX_PENDING_FEEDBACK);
}

/**
 * 把反馈翻成派活文本里的一段。
 *
 * 来源要标出来：人说的话和机器的话权重不同 —— critic 可能看错，人不会。
 */
export function renderFeedback(notes: readonly FeedbackNote[]): string[] {
  if (notes.length === 0) return [];
  const label: Record<FeedbackSource, string> = {
    human: "人已经明确要求",
    critic: "评审打回（可质疑，但要说清为什么它错了）",
    verify: "机器验收报的",
  };
  const lines = ["上一轮没过，这是已经收集到的意见（按时间顺序）："];
  for (const note of notes) {
    lines.push("");
    lines.push("--- " + label[note.source] + " ---");
    lines.push(note.text);
  }
  lines.push("");
  lines.push("这些意见不改变验收命令：判据仍由机器执行，不许靠改断言让它变绿。");
  return lines;
}

/** 标成已喂。dispatch 一发起就调 —— 反馈已经交给 worker，再喂一次只会重复。 */
export function consumePendingFeedback(
  cwd: string,
  taskId: string,
  consumedIds?: readonly number[],
): FeedbackLedger {
  const ledger = readFeedbackLedger(cwd, taskId);
  let changed = false;
  const notes = ledger.notes.map((note, index) => {
    if (note.consumed) return note;
    if (consumedIds && !consumedIds.includes(index)) return note;
    changed = true;
    return { ...note, consumed: true };
  });
  if (!changed) return ledger;
  const next = { ...ledger, notes };
  writeFeedbackLedger(cwd, taskId, next);
  return next;
}

export function reviewRounds(cwd: string, taskId: string): number {
  return readFeedbackLedger(cwd, taskId).reviewRounds;
}

/** 记一轮 critic 打回，返回累计轮次。 */
export function recordReviewRound(cwd: string, taskId: string): number {
  const ledger = readFeedbackLedger(cwd, taskId);
  const next = { ...ledger, reviewRounds: ledger.reviewRounds + 1 };
  writeFeedbackLedger(cwd, taskId, next);
  return next.reviewRounds;
}
