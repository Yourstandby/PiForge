/**
 * 交证（evidence）：把「做完了」和「验过了」拆成两件事。
 *
 * 为什么用 refs 而不是新字段：黑板记录是**线上契约**，多一个字段就要改
 * sanitize / 回放 / NDJSON 传输 / 工具声明四处，而工具声明每轮都进前缀
 * （见 board-actions.test.ts 的 1800 字符预算）。refs 本来就是「路径/commit」
 * 的自由锚点，扩展它的语义成本为零，历史记录也天然兼容。
 *
 * 两种锚点：
 *   commit:<sha>                提交锚点（7–40 位十六进制）
 *   verify:<exitCode>:<command> 校验证据（退出码 + 命令，命令可含冒号）
 *
 * 判据只有一条：**有 verify 且全部 exitCode === 0** 才算验过。
 * 只有 commit 没有 verify = 改了但没人证明它是对的，这是最常见的假完成。
 */
import type { BoardEntry } from "../../contract/domains/board.ts";

export interface VerifyEvidence {
  command: string;
  exitCode: number;
}

export interface EntryEvidence {
  commits: string[];
  verifies: VerifyEvidence[];
}

export type VerifyTone = "none" | "ok" | "fail";

const COMMIT = /^commit:([0-9a-fA-F]{7,40})$/;
const VERIFY = /^verify:(-?\d{1,3}):(.*)$/;

/** 从一条记录的 refs 里取交证。形状不对的锚点忽略（宽容读，写侧另有校验）。 */
export function entryEvidence(entry: Pick<BoardEntry, "refs">): EntryEvidence {
  const commits: string[] = [];
  const verifies: VerifyEvidence[] = [];
  for (const ref of entry.refs ?? []) {
    const value = ref.trim();
    const commit = COMMIT.exec(value);
    if (commit) {
      commits.push(commit[1]!);
      continue;
    }
    const verify = VERIFY.exec(value);
    if (!verify) continue;
    const exitCode = Number(verify[1]);
    if (!Number.isFinite(exitCode)) continue;
    const command = verify[2]!.trim();
    if (!command) continue;
    verifies.push({ command, exitCode });
  }
  return { commits, verifies };
}

/**
 * 校验结论：失败优先。
 *
 * 一条记录里既有成功又有失败（重跑过）时判 fail —— 人只会看最后一眼，
 * 把「后来又跑通了」当成通过，就会漏掉最后一次其实是红的。
 */
export function verifyTone(entry: Pick<BoardEntry, "refs">): VerifyTone {
  const { verifies } = entryEvidence(entry);
  if (verifies.length === 0) return "none";
  return verifies.every((item) => item.exitCode === 0) ? "ok" : "fail";
}

/** 一条记录报出来的证据：commit / verify 两种锚点有没有、是不是通过。 */
export interface DeliveryEvidence {
  /** 带 `commit:<sha>` 锚点（有具体改动落地）。 */
  commit: boolean;
  /** 带 `verify:<exitCode>:<cmd>` 锚点且全部通过（自己跑过校验）。 */
  verified: boolean;
}

/**
 * 这条记录是不是「一次交付」—— 判据是**它带了什么证据**，不是它被贴了哪种 kind。
 *
 * 背景：准入检查的「黑板上有交付物」原来只数 `kind === "artifact"`，而"完成一件事"
 * 根本不需要人手动把记录标成 artifact：实测里 4 条带 commit/verify 的汇报全是
 * kind=note（面板输入框的类型按钮里也没有 artifact），于是交付条数永远是 0，
 * deliver 那一行红着，人只能自己去点「放行」。
 */
export function deliveryEvidence(entry: Pick<BoardEntry, "refs">): DeliveryEvidence {
  const { commits } = entryEvidence(entry);
  return { commit: commits.length > 0, verified: isVerified(entry) };
}

/** 有 commit 或 verify 锚点 = 这条记录确实在报一件做完的事。 */
export function isDelivery(entry: Pick<BoardEntry, "refs">): boolean {
  const evidence = deliveryEvidence(entry);
  return evidence.commit || evidence.verified;
}

export function isVerified(entry: Pick<BoardEntry, "refs">): boolean {
  return verifyTone(entry) === "ok";
}

/**
 * 交付了但没验过的收口记录：`kind="artifact"` 且带 `task:<id>`。
 *
 * 只看收口不看声明：声明阶段本来就不该有证据（还没做）。
 */
export function unverifiedArtifacts(entries: readonly BoardEntry[]): BoardEntry[] {
  return entries.filter((entry) => {
    if (entry.kind !== "artifact") return false;
    const closes = (entry.refs ?? []).some((ref) => ref.trim().startsWith("task:"));
    if (!closes) return false;
    return !isVerified(entry);
  });
}

export interface EvidenceStats {
  /** 收口记录总数（artifact + task:<id>）。 */
  delivered: number;
  /** 其中带成功校验证据的。 */
  verified: number;
  /** 带校验证据但退出码非 0 的：这是**真阻塞**，比没验过更该红。 */
  failed: number;
  /** 带 commit 锚点的收口数。 */
  committed: number;
}

export function evidenceStats(entries: readonly BoardEntry[]): EvidenceStats {
  const out: EvidenceStats = { delivered: 0, verified: 0, failed: 0, committed: 0 };
  for (const entry of entries) {
    if (entry.kind !== "artifact") continue;
    if (!(entry.refs ?? []).some((ref) => ref.trim().startsWith("task:"))) continue;
    out.delivered += 1;
    const tone = verifyTone(entry);
    if (tone === "ok") out.verified += 1;
    else if (tone === "fail") out.failed += 1;
    if (entryEvidence(entry).commits.length > 0) out.committed += 1;
  }
  return out;
}

/** 一行交证摘要：给流与抽屉用（只渲染一行时也只占一行）。 */
export function describeEvidence(entry: Pick<BoardEntry, "refs">): string {
  const { commits, verifies } = entryEvidence(entry);
  const parts: string[] = [];
  if (commits.length > 0) parts.push("commit " + commits[0]!.slice(0, 7));
  if (verifies.length > 0) {
    const failed = verifies.filter((item) => item.exitCode !== 0).length;
    parts.push(failed === 0 ? "verify ok×" + verifies.length : "verify fail×" + failed);
  }
  return parts.join(" · ");
}
