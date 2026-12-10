/**
 * 复核锚点：`review:<seat>` —— 谁复核过这条交付。
 *
 * 为什么要另一个人：作者自报 done 是最便宜的谎（改完直接说"好了"）。
 * 复核者 != 作者这条规矩靠机器判，不靠人自觉。
 */
import type { BoardEntry } from "../../contract/domains/board.ts";
import { entryEvidence, isVerified } from "./evidence.ts";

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
/**
 * 一次交付的核对结果：证据够不够、改了的东西在不在声明范围内。
 *
 * 为什么合成一个出口：QA 席位的活就是「核对这一次交付」，而它拿到手的是两段互不
 * 相干的原始数据 —— 黑板上的 commit 锚点、和某个调用方去 `git show` 出来的文件列表。
 * 规则散在两侧时，任何一侧漏判都会让「越界」静默通过（而越界在多席位共用一个
 * checkout 时正是最贵的那种事故）。
 */
export interface DeliveryAudit {
  /** 这条记录报出来的 commit（可能为空：只报 verify 也算交付）。 */
  commits: string[];
  /** 带了通过的校验证据。 */
  verified: boolean;
  /** 声明的改动范围；undefined = 这条派活压根没声明（未知 ≠ 越界）。 */
  declared: string[] | undefined;
  /** 实际改了但不在声明范围内的文件。没有声明时恒为空。 */
  outOfScope: string[];
  /** 可以交给人看的一句话结论（空串 = 没有问题）。 */
  verdict: string;
}

/**
 * 核对一次交付。
 *
 * `changed` 由调用方给（真实来源是 `git show --name-only <sha>`）；这里只做判定，
 * 不碰进程 —— 规则能被单测锁住，也不必为了测一句「改没改别的文件」起一个 git。
 */
/** 黑板里最后一次派活的范围标记 seq（没有标记时 undefined）。 */
export function latestScopeSeq(entries: readonly BoardEntry[]): number | undefined {
  let latest: number | undefined;
  for (const entry of entries) {
    for (const ref of entry.refs ?? []) {
      const match = /^scope:(\d+)$/.exec(ref.trim());
      if (!match) continue;
      const seq = Number(match[1]);
      if (latest === undefined || seq > latest) latest = seq;
    }
  }
  return latest;
}

/**
 * 从黑板回收「这条交付声明的改动范围」。
 *
 * 范围有两个来源，顺序固定：
 *  1. Host 派活时钉在板上的 `scope:<派活seq>` + `file:<路径>` 标记（推导演出来的范围
 *     没有正文可读，见 agent-host/board-dispatch.ts）；
 *  2. 派活记录正文里的「改动范围：」一行（人写的）。
 *
 * 为什么需要它：QA 的验收口径是「git show 的实际文件 vs 声明范围」，而没有这一步，
 * 判定方拿到的 declared 永远是 undefined —— 越界判定静默失效，正是这个功能最该防的事。
 *
 * 两条都拿不到就返回 undefined（未知 ≠ 越界），不猜。
 */
export function declaredScope(
  entries: readonly BoardEntry[],
  /**
   * 哪一单的边界。省略 = 黑板里最新那一单 —— 交付记录没有指回派活 seq 的反向指针，
   * 而串行派活时「最近一次声明的范围」就是当前这批的边界（错判的代价是会多报一条
   * 越界提醒，比完全不判要小）。
   */
  seq?: number,
): string[] | undefined {
  const wanted = seq ?? latestScopeSeq(entries);
  const files = new Set<string>();
  const marker = wanted === undefined ? null : "scope:" + wanted;
  for (const entry of entries) {
    if (marker === null) break;
    const refs = entry.refs ?? [];
    if (!refs.includes(marker)) continue;
    for (const ref of refs) {
      const value = ref.trim();
      if (value.startsWith("file:") && value.length > "file:".length) files.add(value.slice(5));
    }
  }
  if (files.size > 0) return [...files];
  /**
   * 退回正文：「改动范围：a.ts b.ts」这一行（人写的派活常见形态）。
   *
   * 只扫**当前这一单**：带别的 `scope:<seq>` 标记的记录属于别的派活，它正文里的
   * 范围不能拿来判这一单 —— 否则同一会话里两次派活会共用一份边界，越界永远抓不到。
   * 不带任何 scope 标记的记录（人直接写的那条）仍然算。
   */
  const own = (entry: BoardEntry): boolean => {
    const refs = entry.refs ?? [];
    return !refs.some((ref) => /^scope:\d+$/.test(ref.trim())) || (marker !== null && refs.includes(marker));
  };
  for (const entry of entries) {
    if (!own(entry)) continue;
    const line = /^\s*(?:改动范围|files)\s*[：:]\s*(.+)$/im.exec(entry.text ?? "");
    if (!line) continue;
    const parsed = line[1]!
      .split(/[、,，\s]+/)
      .map((file) => file.replace(/^["'`]|["'`]$/g, "").trim())
      .filter((file) => file.length > 0);
    if (parsed.length > 0) return parsed;
  }
  return undefined;
}
export function auditDelivery(input: {
  entry: Pick<BoardEntry, "refs">;
  /** 声明的改动范围（assign[].files 或正文「改动范围：」行）。 */
  declared?: readonly string[] | undefined;
  /** 实际改动过的文件。 */
  changed?: readonly string[] | undefined;
}): DeliveryAudit {
  const { commits } = entryEvidence(input.entry);
  const verified = isVerified(input.entry);
  const declared = input.declared && input.declared.length > 0 ? [...input.declared] : undefined;
  const outOfScope = input.changed ? outOfScopeChanges(input.changed, declared) : [];
  /**
   * 结论按「能不能放行」排序：越界比没证据更严重 —— 它改到了别人声明的地方，
   * 而没证据只是这件事没被证明。
   */
  const verdict =
    outOfScope.length > 0
      ? "越界 " + outOfScope.length + " 个文件：" + outOfScope.slice(0, 3).join(", ") +
        (outOfScope.length > 3 ? " +" + (outOfScope.length - 3) : "")
      : !verified
        ? "缺校验证据"
        : "";
  return { commits, verified, declared, outOfScope, verdict };
}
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
