/**
 * 交付自动对账：席位 post 完交付，Host 立刻用 git 核对一次「改的是不是他该改的」。
 *
 * 为什么必须自动做：QA 的验收口径（人定的 2+3）是「git show 拿到的文件 vs 派活声明的
 * 范围」，这套规则以前只写在 QA 的任务书里 —— 靠席位自觉执行。席位一旦漏跑这条命令，
 * 越界就静默通过，而这正是多席位共用一个 checkout 时最贵的事故。
 *
 * 三个刻意的取舍：
 *  1. 只在记录带 `commit:` 锚点时跑：没提交的交付没有可对账的 diff，硬跑只会误报；
 *  2. 结论写 **question** 而不是 note：越界要人看见并做决定（改回去 / 扩大范围 / 接受），
 *     而 note 在人眼里和寒暄同形；question 还会让 gate 的 quiet 条件红起来；
 *  3. 每一条交付只对账一次（refs 里 `audit:<seq>` 判重）：黑板会重放，重复写板会把
 *     同一个问题刷成一片。
 */
import type { BoardEntry } from "../contract/domains/board.ts";
import { entryEvidence } from "../lib/collab/evidence.ts";
import { declaredScope } from "../lib/collab/review.ts";
import { getCollabBoard } from "./collab-board.ts";
import { resolveBoardScope } from "./board-scope.ts";
import { getAgentDir } from "./sdk-adapter.ts";
import { auditCommittedDelivery } from "./git-delivery.ts";

/** 对账结论的锚点前缀：`audit:<交付记录 seq>`，既做判重也供面板认出这是机器记录。 */
export const DELIVERY_AUDIT_REF = "audit:";

export interface DeliveryAuditInput {
  sessionId: string;
  entry: BoardEntry;
  cwd: string | null;
}

/**
 * 对账一条刚写进黑板的交付，越界/缺证据时补一条 question。
 *
 * 返回写进工具结果的那一句（null = 没问题或不是交付）。调用方拿它拼在工具结果后面，
 * 让模型当场知道「你交的东西越界了」，而不是等人下次打开面板才发现。
 */
export async function auditBoardDelivery(input: DeliveryAuditInput): Promise<string | null> {
  if (!input.cwd) return null;
  const { commits } = entryEvidence(input.entry);
  if (commits.length === 0) return null;

  const board = getCollabBoard(getAgentDir(), resolveBoardScope(input.sessionId).board);
  const page = board.read({ limit: 80 });
  const marker = DELIVERY_AUDIT_REF + input.entry.seq;
  /* 同一条交付只对账一次：重放/重连不该把同一个问题刷成一片。 */
  if (page.entries.some((row) => (row.refs ?? []).includes(marker))) return null;

  /* 声明范围取黑板里最新那一单（交付记录没有指回派活 seq 的反向指针）。 */
  const declared = declaredScope(page.entries);
  const audit = await auditCommittedDelivery({ cwd: input.cwd, entry: input.entry, declared });
  if (!audit.verdict) return null;

  const detail =
    "交付核对：#" + input.entry.seq + " " + audit.verdict +
    (declared ? "（本次派活声明的范围：" + declared.slice(0, 5).join(", ") + "）" : "（这次派活没有声明改动范围，先按未知处理）");
  try {
    board.post({
      author: { id: "host:delivery-audit", name: "Host", role: "parent" },
      kind: "question",
      text: detail + " —— 请确认这些文件是否在本次派活范围内：是该扩大范围，还是把它改回去。",
      summary: "交付核对：" + audit.verdict,
      refs: [marker, ...audit.commits.map((commit) => "commit:" + commit)],
    });
  } catch {
    /* 写不进板不该让会话挂掉：结论仍回给调用方（模型能看到）。 */
  }
  return detail;
}
