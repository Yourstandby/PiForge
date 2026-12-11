"use client";

/**
 * 提问卡片上的决策 key 徽标。
 *
 * 为什么需要它：带 \`[key=xxx]\` 的提问只能被 \`resolve:xxx\` **点名**关闭。没有徽标时，
 * 人看不见 key，回答也就不会带上它 —— 于是面板一直显示「N 个待回答」，而实际早就答完了。
 * 已关闭的置灰并写明「已由 #12 关闭」：同一条提问被问两次时，人能一眼分清哪条还有效。
 */

import { parseDecisionKey } from "@/lib/collab/decision-key";

export function DecisionKeyBadge({
  item,
  closedKeys,
}: {
  item?: { boardKind?: string | undefined; text: string } | null;
  /** key → 关掉它的那条记录 seq。 */
  closedKeys?: Record<string, number> | undefined;
}) {
  if (!item || item.boardKind !== "question") return null;
  const key = parseDecisionKey(item.text);
  if (!key) return null;
  const closedBy = closedKeys?.[key] ?? null;
  return (
    <span
      className="msg-key ml-1 shrink-0 rounded-[4px] px-1 font-mono text-[10px] leading-4"
      style={
        closedBy
          ? { color: "#6B7280", background: "#F3F4F6" }
          : { color: "#4F46E5", background: "#F7F8FE", border: "1px solid #C7CBF5" }
      }
      title={
        closedBy
          ? "这条决策已经被点名关闭（回答里带了 resolve:" + key + "）"
          : "回答这条提问会自动带上 resolve:" + key + "，把它关掉"
      }
    >
      [key={key}]
      {closedBy ? " 已由 #" + closedBy + " 关闭" : ""}
    </span>
  );
}
