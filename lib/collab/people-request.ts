/**
 * 「我这块要更多人」——写成黑板事实，而不是私聊或一句自然语言。
 *
 * 为什么是 refs：申请要能被 gate 统计、被 UI 聚合、被派发入口校验；写进正文
 * 就只能靠正则猜，猜错时人看不出任何异常。格式：
 *
 *   kind: "task"
 *   refs: ["request:people", "scope:lib/collab/*,src/ui/*", "budget:20000"]
 *
 * 配额判定不在这里：申请只是事实，能不能真派由 agent-host/collab-capacity.ts
 * 在派生入口（spawnSubagent）上判，避免"申请被批准"变成一次橡皮图章。
 */
import type { BoardEntry } from "@contract/domains/board";

export const PEOPLE_REQUEST_REF = "request:people";

/**
 * 配额拒绝的事实：Host 判超限时写一条，前端据此把「等人手」改成「配额已满」。
 *
 * 不加这条，被拒的事只回到模型那一轮的工具结果里 —— 界面上那个节点永远在
 * 琥珀脉冲地等人，而实际上配额早就满了，谁也不会去改申请。
 */
export const QUOTA_DENIED_REF = "quota:denied";

export interface PeopleRequest {
  seq: number;
  authorId: string;
  /** 打算碰哪些文件（可空：空表示"还没想清楚"，派发时会被范围检查拦下）。 */
  scope: readonly string[];
  /** 打算给下游的上下文预算（可空）。 */
  budget: number | null;
}

export interface QuotaDenial {
  seq: number;
  authorId: string;
  /** depth / fanout / budget；认不出来就 null（老记录或手写）。 */
  reason: string | null;
  detail: string;
}

export function quotaDenialOf(entry: BoardEntry): QuotaDenial | null {
  const refs = entry.refs ?? [];
  if (!refs.some((ref) => ref.trim() === QUOTA_DENIED_REF)) return null;
  const reasonRef = refs.map((ref) => ref.trim()).find((ref) => ref.startsWith("reason:"));
  return {
    seq: entry.seq,
    authorId: entry.author.id,
    reason: reasonRef ? reasonRef.slice("reason:".length) : null,
    detail: entry.text,
  };
}

/**
 * 每位作者最后一条「配额被拒」：只要它比该人的申请更新，就说明这次申请被拒过。
 *
 * 申请后重新提一次（更新的 request）就会清掉旧的拒绝 —— 口径是"最近一次尝试的结论"。
 */
export function quotaDenialsByAuthor(entries: readonly BoardEntry[]): Map<string, QuotaDenial> {
  const out = new Map<string, QuotaDenial>();
  for (const entry of [...entries].sort((left, right) => left.seq - right.seq)) {
    const denial = quotaDenialOf(entry);
    if (denial) {
      out.set(denial.authorId, denial);
      continue;
    }
    const request = peopleRequestOf(entry);
    if (request) out.delete(request.authorId);
  }
  return out;
}

export function peopleRequestOf(entry: BoardEntry): PeopleRequest | null {
  const refs = entry.refs ?? [];
  if (!refs.some((ref) => ref.trim() === PEOPLE_REQUEST_REF)) return null;
  const scope: string[] = [];
  let budget: number | null = null;
  for (const raw of refs) {
    const ref = raw.trim();
    if (ref.startsWith("scope:")) {
      for (const item of ref.slice("scope:".length).split(",")) {
        const value = item.trim();
        if (value) scope.push(value);
      }
    } else if (ref.startsWith("budget:")) {
      const value = Number(ref.slice("budget:".length));
      if (Number.isFinite(value) && value > 0) budget = value;
    }
  }
  return { seq: entry.seq, authorId: entry.author.id, scope, budget };
}

/**
 * 还在等人的申请：每位作者只保留最后一条，且该条之后他交了交付物就算已消化
 * （否则一次申请会永远挂在节点上，人分不清是"还在等"还是"早就做完了"）。
 */
export function openPeopleRequests(entries: readonly BoardEntry[]): PeopleRequest[] {
  const latest = new Map<string, PeopleRequest>();
  for (const entry of [...entries].sort((left, right) => left.seq - right.seq)) {
    const request = peopleRequestOf(entry);
    if (request) {
      latest.set(request.authorId, request);
      continue;
    }
    if (entry.kind === "artifact" || entry.kind === "claim") latest.delete(entry.author.id);
  }
  return [...latest.values()];
}
