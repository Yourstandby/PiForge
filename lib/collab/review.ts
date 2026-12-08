/**
 * 复核锚点：`review:<seat>` —— 谁复核过这条交付。
 *
 * 为什么要另一个人：作者自报 done 是最便宜的谎（改完直接说"好了"）。
 * 复核者 != 作者这条规矩靠机器判，不靠人自觉。
 */
import type { BoardEntry } from "../../contract/domains/board.ts";
import { isVerified } from "./evidence.ts";

export function reviewers(entry: { refs?: readonly string[] | undefined }): string[] {
  const out: string[] = [];
  for (const ref of entry.refs ?? []) {
    const match = /^review:([^\s:][^:]{0,40})$/.exec(ref.trim());
    if (match) out.push(match[1]!.trim());
  }
  return out;
}

/** 这条交付被作者之外的人复核过（同一个 id 自评不算）。 */
export function isReviewed(entry: { refs?: readonly string[] | undefined; author: BoardEntry["author"] }): boolean {
  return reviewers(entry).some((name) => name !== entry.author.id && name !== entry.author.name);
}

export interface ReviewFinding {
  seq: number;
  /** 复核者；没有复核者时为空（= 没人看过）。 */
  reviewers: string[];
  verified: boolean;
  reviewed: boolean;
}

/**
 * 收口记录的两件事：**验过**和**被人看过**。
 *
 * 分开报而不是合成一个布尔：验过但没人看 = 复核缺位，没人看也没验 = 假完成，
 * 两种情况该给的提示完全不同（前者叫另一个席位来看，后者补跑校验）。
 */
export function reviewFindings(entries: readonly BoardEntry[]): ReviewFinding[] {
  return entries
    .filter((entry) => entry.kind === "artifact" && (entry.refs ?? []).some((ref) => ref.trim().startsWith("task:")))
    .map((entry) => ({
      seq: entry.seq,
      reviewers: reviewers(entry),
      verified: isVerified(entry),
      reviewed: isReviewed(entry),
    }));
}

/**
 * 越界判定：这些实际改动的文件里，有多少不在派活声明的范围内。
 *
 * 为什么是纯函数：真正的文件列表来自 `git show --name-only`（调用方给），
 * 这里只做集合比较 —— 判定逻辑能被单测锁住，不必为了测一句"改没改别的文件"
 * 去起一个 git 进程。
 *
 * 未声明 files 的派活一律视为「范围未知」而不是「范围为空」：把未知当越界，
 * 会让所有只写了任务的派活全部变红。
 */
export function outOfScopeChanges(
  changed: readonly string[],
  declared: readonly string[] | undefined,
): string[] {
  if (!declared || declared.length === 0) return [];
  const allowed = new Set(declared.map((file) => file.trim().replace(/^\.\//, "").replace(/\\/g, "/")));
  return changed
    .map((file) => file.trim().replace(/^\.\//, "").replace(/\\/g, "/"))
    .filter((file) => file.length > 0 && !allowed.has(file));
}
