"use client";

/**
 * 「派活被拦下」那张卡。
 *
 * 要修的是什么：Host 侧 change-scope 已经把候选路径算出来了，催办记录却只把它拼成
 * 一行灰字。拒绝本身是对的（判不准就不派），但没有出口的拒绝不是门而是墙 ——
 * 人看见的是一段说明 + 两个读不懂的芯片，然后坐在那里等一个不会来的派活。
 *
 * 两条出口，都不另开派发通道：
 *   1. 一键重派：发出的正文和人在输入框里手打的一模一样（@席位 + 「改动范围：」一行），
 *      走的就是 send 那条路；
 *   2. 改范围再派：只把这条正文填进输入框，人不确认就什么都不会发生 ——
 *      候选是机器按相关度猜的，改范围恰恰是最常见的需求。
 */
import { useState } from "react";
import { scopeRepostFiles, scopeRepostText, type ScopeRepostRow } from "../../lib/collab/scope-repost.ts";

export type ScopeNudgeRow = ScopeRepostRow;

/** 拒绝理由 → 人话。理由码本身留给 refs / 日志，别铺到脸上。 */
const REASON_LABEL: Record<string, string> = {
  "no-files": "没写改动范围",
  "unmatched-glob": "范围匹配不到文件",
  "too-broad": "一次会碰太多文件",
  "hot-file": "范围里有并发共享的热文件",
  overlap: "两个席位撞了同一批文件",
};

export function ScopeNudgeCard({
  rows,
  reason,
  onRepost,
  onPrefill,
  posting,
}: {
  rows: readonly ScopeNudgeRow[];
  reason?: string | undefined;
  /** 直接派：和人在输入框按下发送是同一条路。 */
  onRepost?: ((text: string, kind: "task") => void) | undefined;
  /** 只填进输入框，不发：人不确认就不该有副作用。 */
  onPrefill?: ((text: string) => void) | undefined;
  posting?: boolean | undefined;
}) {
  const [sent, setSent] = useState<string | null>(null);
  const files = scopeRepostFiles(rows);
  const first = rows[0];
  const pick = (row: ScopeNudgeRow) => {
    onRepost?.(scopeRepostText(row, files), "task");
    setSent(row.seat);
  };
  return (
    <div className="scope-nudge" data-done={sent !== null ? "true" : undefined}>
      <div className="scope-nudge-head">
        <span className="scope-nudge-title">派活被拦下</span>
        <span className="scope-nudge-reason">{REASON_LABEL[reason ?? ""] ?? "范围不明确"}</span>
      </div>
      {files.length > 0 && (
        <div className="scope-nudge-files">
          {files.map((file) => (
            <span className="record-ref" key={file} title={file}>
              {file}
            </span>
          ))}
        </div>
      )}
      <div className="scope-nudge-actions">
        {first && onRepost
          ? rows.map((row) => (
              <button
                type="button"
                className="msg-badge scope-nudge-go"
                key={row.seat + "\u0000" + row.task}
                disabled={posting || sent !== null}
                onClick={() => pick(row)}
              >
                {sent === row.seat ? "已按这个范围重派" : "按这个范围重派给 " + row.seat}
              </button>
            ))
          : null}
        {first && onPrefill ? (
          <button
            type="button"
            className="msg-badge scope-nudge-edit"
            disabled={posting || sent !== null}
            onClick={() => onPrefill(scopeRepostText(first, files))}
          >
            改范围再派
          </button>
        ) : null}
        {files.length === 0 && <span className="scope-nudge-hint">补一句「改动范围：…」再发一次。</span>}
      </div>
    </div>
  );
}
