/**
 * 文件级租约（lease）：把「我要改这几个文件」变成有归属、有时限的占用。
 *
 * 纯函数、无 I/O、无别名引用（\`node --test\` 直接跑 TS，见 assign.ts 顶部那条注释）。
 * 折叠规则是**唯一判据**：谁来问「我能不能改这个文件」，都走 foldLeases 得到同一答案。
 *
 * 折叠顺序（后写的记录赢，黑板本来就是只追加）：
 *   1. 只看 kind="claim" 且带 lease 的记录；
 *   2. state="released" → 该文件从占用表里删掉；
 *   3. state="held" 且 expiresAt > now → 记 held；
 *   4. state="held" 且 expiresAt <= now → 记 stalled（不删：有人可能有半成品在工作区）；
 *   5. 换人认领（holderId 变了）覆盖前一条，但要留 steal 痕迹由调用方判定。
 */
import type { BoardEntry, BoardLease } from "../../contract/domains/board.ts";

export interface LeaseConflict {
  path: string;
  holderId: string;
  holderName: string;
  state: "held" | "stalled";
  expiresAt: number;
  /** 冲突方是被判定为过期（stalled）的：此时允许显式 steal 接手。 */
  stalled: boolean;
}

export interface LeaseFold {
  /** 仍然有效（未过期、未释放）的占用：path → lease。 */
  held: Map<string, BoardLease>;
  /** 已过期但没人接手的占用：path → lease。写前必须显式 steal + 通知。 */
  stalled: Map<string, BoardLease>;
}

function emptyFold(): LeaseFold {
  return { held: new Map(), stalled: new Map() };
}

function normalizePath(value: string): string {
  return value.trim().replace(/^\.\//, "").replace(/\\/g, "/");
}

/** 记录里带的租约；形状不对就当没有（宽容读，严格写）。 */
export function readLease(raw: unknown): BoardLease | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const files = Array.isArray(record.files)
    ? record.files.filter((item): item is string => typeof item === "string" && item.trim() !== "")
    : [];
  if (files.length === 0) return undefined;
  const holderId = typeof record.holderId === "string" ? record.holderId.trim() : "";
  if (!holderId) return undefined;
  const acquiredAt = typeof record.acquiredAt === "number" ? record.acquiredAt : 0;
  const expiresAt = typeof record.expiresAt === "number" ? record.expiresAt : 0;
  const state = record.state === "released" || record.state === "stalled" ? record.state : "held";
  const verify = record.verify && typeof record.verify === "object"
    ? (record.verify as { command?: unknown; exitCode?: unknown })
    : null;
  return {
    files: files.map(normalizePath),
    holderId,
    holderName: typeof record.holderName === "string" ? record.holderName : holderId,
    acquiredSeq: typeof record.acquiredSeq === "number" ? record.acquiredSeq : 0,
    acquiredAt,
    expiresAt,
    state,
    ...(typeof record.stalledAt === "number" ? { stalledAt: record.stalledAt } : {}),
    ...(record.steal === true ? { steal: true } : {}),
    ...(typeof record.commit === "string" && record.commit ? { commit: record.commit } : {}),
    ...(verify && typeof verify.command === "string" && typeof verify.exitCode === "number"
      ? { verify: { command: verify.command, exitCode: verify.exitCode } }
      : {}),
  };
}

/**
 * 把一页（或整块）黑板折成当前占用表。
 *
 * \`now\` 显式传入而不是读 Date.now：过期判定必须可测，也不能让同一个面板
 * 在一次渲染里对同一批记录得出两个答案。
 */
export function foldLeases(entries: readonly BoardEntry[], now: number): LeaseFold {
  const fold = emptyFold();
  const ordered = [...entries].sort((a, b) => a.seq - b.seq);
  for (const entry of ordered) {
    if (entry.kind !== "claim") continue;
    const lease = readLease(entry.lease);
    if (!lease) continue;
    for (const path of lease.files) {
      if (lease.state === "released") {
        fold.held.delete(path);
        fold.stalled.delete(path);
        continue;
      }
      const live = lease.expiresAt > now;
      const prior = fold.held.get(path) ?? fold.stalled.get(path);
      /* 同一持有人续租：只刷新时长，不产生新冲突。 */
      if (prior && prior.holderId === lease.holderId) {
        fold.stalled.delete(path);
        if (live) fold.held.set(path, lease);
        else fold.stalled.set(path, { ...lease, stalledAt: lease.expiresAt });
        continue;
      }
      if (live) {
        fold.stalled.delete(path);
        fold.held.set(path, lease);
      } else {
        fold.held.delete(path);
        fold.stalled.set(path, { ...lease, stalledAt: lease.expiresAt });
      }
    }
  }
  return fold;
}

/**
 * 能不能在 \`holderId\` 名下占这些文件。
 *
 * 返回空数组 = 全部可用。占不了的文件逐条给出占用方，调用方据此生成拒绝文案：
 * 「lib/x.ts 被 Coder 占着（到 14:20）」比「有冲突」有用得多。
 *
 * 过期（stalled）也算冲突，但标记 \`stalled: true\` —— 那时允许显式 steal。
 */
export function leaseConflicts(
  fold: LeaseFold,
  files: readonly string[],
  holderId: string,
): LeaseConflict[] {
  const out: LeaseConflict[] = [];
  for (const raw of files) {
    const path = normalizePath(raw);
    if (!path) continue;
    const held = fold.held.get(path);
    if (held && held.holderId !== holderId) {
      out.push({
        path,
        holderId: held.holderId,
        holderName: held.holderName,
        state: "held",
        expiresAt: held.expiresAt,
        stalled: false,
      });
      continue;
    }
    const stalled = fold.stalled.get(path);
    if (stalled && stalled.holderId !== holderId) {
      out.push({
        path,
        holderId: stalled.holderId,
        holderName: stalled.holderName,
        state: "stalled",
        expiresAt: stalled.expiresAt,
        stalled: true,
      });
    }
  }
  return out;
}

/** 租约是否仍然有效（未过期、未释放）。 */
export function isLeaseLive(lease: BoardLease, now: number): boolean {
  return lease.state !== "released" && lease.expiresAt > now;
}

/**
 * 把调用方给的 ttl 夹到合法区间。
 *
 * 非法值不报错而是落到缺省：租约是基础设施，宁可给一个合理默认，
 * 也别让一次参数手误把整条投稿打回（缺省 30 分钟，上限 6 小时）。
 */
export function claimTtl(raw: unknown, min: number, max: number, fallback: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return fallback;
  return Math.min(max, Math.max(min, Math.floor(raw)));
}

/** 冲突文案：一行一个文件，直接能贴进拒绝响应。 */
export function describeConflicts(conflicts: readonly LeaseConflict[], now: number): string {
  return conflicts
    .map((item) => {
      const state = item.stalled
        ? "已过期(stalled)，可显式 steal 接手"
        : "剩余 " + Math.max(1, Math.ceil((item.expiresAt - now) / 60_000)) + " 分钟";
      return item.path + " ← " + item.holderName + "（" + state + "）";
    })
    .join("；");
}
