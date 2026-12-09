"use client";

/**
 * 「派活被拦下」那张卡。
 *
 * 要修的是什么：Host 侧 change-scope 已经把候选路径算出来了，催办记录却只把它拼成
 * 一行灰字。拒绝本身是对的（判不准就不派），但没有出口的拒绝不是门而是墙 ——
 * 人看见的是一段说明 + 两个读不懂的芯片，然后坐在那里等一个不会来的派活。
 *
 * 这里把 assign 骨架（files = 候选范围）直接渲染成按钮：点一下发出的就是一条合法的
 * 派活记录（@席位 + 正文「改动范围：」一行），和人在输入框里手打完全同一条路 ——
 * 不另开一套"确认后派发"的通道，否则又长出一个和黑板分叉的真相。
 */
import { useState } from "react";

export interface ScopeNudgeRow {
  seat: string;
  task: string;
  files?: readonly string[] | undefined;
}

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
  posting,
}: {
  rows: readonly ScopeNudgeRow[];
  reason?: string | undefined;
  /** 重派：外层走的是人按下输入框那次提交（send），所以它和手打是同一条路。 */
  onRepost?: ((text: string, kind: "task") => void) | undefined;
  posting?: boolean | undefined;
}) {
  const [sent, setSent] = useState<string | null>(null);
  const files = [...new Set(rows.flatMap((row) => row.files ?? []))];
  const pick = (row: ScopeNudgeRow) => {
    const lines = ["@" + row.seat + " " + row.task];
    if (files.length > 0) lines.push("改动范围：" + files.join("、"));
    onRepost?.(lines.join("\n"), "task");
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
        {rows.length > 0 && onRepost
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
        {files.length === 0 && <span className="scope-nudge-hint">补一句「改动范围：…」再发一次。</span>}
      </div>
    </div>
  );
}
