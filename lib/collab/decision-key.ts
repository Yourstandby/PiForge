/**
 * 决策 key：让「等你拍板」这件事**可以关掉**。
 *
 * 现状的缺口：黑板上有 question 就计一个未决项，靠「一条 answer 抵一条 question」的
 * 净额去算。净额有两个洞 —— 算不出「哪一条」还开着，而且人自己写一句话不会抵消它。
 * 于是「提问 → 已经答了 → 面板还在催」这种假阻塞会一直挂着。
 *
 * firstmate 的做法（bin/fm-classify-lib.sh 的 keyed open/resolved）：提问时带一个
 * `[key=xxx]`，回答时显式点名关掉哪个 key，答案与关闭是同一个动作。这里照它的语义，
 * 但把判据收成一个纯函数，好让 UI 统计、派发、看门狗共用同一份结论。
 *
 * 关闭的三种方式，优先级从硬到软：
 *   1. answer 的 refs 里写 `resolve:<key>` —— 显式点名，最硬；
 *   2. answer 正文里带 `[key=<key>]` —— 人手打出来也算；
 *   3. author.role === "user" 的任何记录 —— 人自己回话了，最近那条提问就此了结。
 */
import type { BoardEntry } from "@contract/domains/board";

/** 关闭 ref 的前缀：`resolve:<key>`。 */
export const DECISION_KEY_REF_PREFIX = "resolve:";
/** 正文里的 key 标记：`[key=xxx]`。key 字符集收窄到 slug，免得解析出半截话。 */
const KEY_MARKER = /\[key=([A-Za-z0-9][A-Za-z0-9._:-]{0,39})\]/;

export function decisionKeyRef(key: string): string {
  return DECISION_KEY_REF_PREFIX + key;
}

/** 从提问正文里抠 key；抠不出就是普通提问（仍会被回答关闭，但不可被点名关闭）。 */
export function parseDecisionKey(text: string | undefined | null): string | null {
  const hit = KEY_MARKER.exec(String(text ?? ""));
  return hit ? hit[1] : null;
}

export interface OpenDecision {
  /** 提问自带的 key；无 key 的提问是 `null`。 */
  key: string | null;
  seq: number;
  text: string;
}

export interface DecisionState {
  /** 还开着的决策（按 seq 递增）。 */
  open: OpenDecision[];
  /** 已经被显式点名称关闭的 key（审计用：谁关的能追到 seq）。 */
  resolvedKeys: { key: string; seq: number }[];
}

/**
 * 扫一遍黑板，得出「哪些决策还开着」。
 *
 * 按 seq 递增扫而不是算净额：必须知道是**哪一条**还开着，才能把选项框挂对地方，
 * 也才能在关掉之后不再催。note / artifact / task 这些记录不关闭决策（它们不是回答），
 * 只有 user 自己写的记录例外 —— 人说话了就等于答了。
 */
export function resolveDecisions(board: readonly BoardEntry[]): DecisionState {
  const pending: OpenDecision[] = [];
  const resolvedKeys: { key: string; seq: number }[] = [];
  const ordered = [...board].sort((a, b) => a.seq - b.seq);

  const closeByKey = (key: string, seq: number): boolean => {
    const at = pending.findIndex((item) => item.key === key);
    if (at < 0) return false;
    pending.splice(at, 1);
    resolvedKeys.push({ key, seq });
    return true;
  };

  for (const entry of ordered) {
    if (entry.kind === "question") {
      pending.push({ key: parseDecisionKey(entry.text), seq: entry.seq, text: String(entry.text ?? "") });
      continue;
    }
    if (entry.kind !== "answer" && entry.author?.role !== "user") continue;

    const refKeys = (entry.refs ?? [])
      .map((ref) => String(ref).trim())
      .filter((ref) => ref.startsWith(DECISION_KEY_REF_PREFIX))
      .map((ref) => ref.slice(DECISION_KEY_REF_PREFIX.length).trim())
      .filter((key) => key.length > 0);
    const markedKey = parseDecisionKey(entry.text);

    let closed = false;
    for (const key of refKeys) closed = closeByKey(key, entry.seq) || closed;
    if (markedKey) closed = closeByKey(markedKey, entry.seq) || closed;
    /* 人自己回话：最近那条提问就此了结（不管它有没有 key —— 人就是权威）。 */
    if (entry.author?.role === "user" && pending.length > 0) {
      pending.pop();
      closed = true;
    }
    /*
     * 没点名、也不是人说的 answer：只关闭最近一条**无 key** 的提问。
     * 带 key 的提问必须被点名关闭 —— 顺手关掉一个带 key 的决策，等于假通过。
     */
    if (!closed && entry.kind === "answer") {
      for (let at = pending.length - 1; at >= 0; at -= 1) {
        if (pending[at].key === null) {
          pending.splice(at, 1);
          break;
        }
      }
    }
  }

  return { open: pending, resolvedKeys };
}

/** 还没关掉的决策条数 —— 面板统计与 quiet 闸门用这一个数。 */
export function countOpenDecisions(board: readonly BoardEntry[]): number {
  return resolveDecisions(board).open.length;
}

/** 还开着、且带 key 的那些（可被 `resolve:<key>` 点名关闭）。 */
export function openDecisionKeys(board: readonly BoardEntry[]): string[] {
  return resolveDecisions(board)
    .open.map((item) => item.key)
    .filter((key): key is string => typeof key === "string" && key.length > 0);
}
