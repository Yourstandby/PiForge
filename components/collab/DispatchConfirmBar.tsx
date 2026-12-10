"use client";

/**
 * 派活前的两件事：交付策略 + 任务书审计。
 *
 * 为什么要一对下拉、而且要同时出现：默认值（canonical + human）会**静默**生效 ——
 * 一次「先本地看看」在默认策略下会变成跑全量验收 + 开 PR，那是最贵的一类误会。
 * 所以两个值必须成对声明：只给一个后端会直接抛（半声明比不声明更危险，
 * 人以为自己定过合并权限了）。这里只给一个时**两个都不发**，并把这件事写在界面上。
 *
 * 审计折叠区的存在理由：verdict.warnings 本来就只躺在 Host 日志里，没人会去看。
 * 警告不阻断派活（设计如此），但「按四段模板重写」得伸手就能够到。
 */

import { useMemo, useState } from "react";
import {
  MERGE_AUTHORITIES,
  TASK_DELIVERY_MODES,
  auditSliceBrief,
  buildTaskBrief,
  deliveryPolicyOrDefault,
  type MergeAuthority,
  type TaskDeliveryMode,
} from "@/lib/collab/task-brief";

export interface DispatchPolicyDraft {
  mode: TaskDeliveryMode | "";
  mergeAuthority: MergeAuthority | "";
}

export const EMPTY_POLICY: DispatchPolicyDraft = { mode: "", mergeAuthority: "" };

const MODE_LABEL: Record<TaskDeliveryMode, string> = {
  canonical: "跑全量验收再开 PR",
  "direct-pr": "直接开 PR",
  "local-only": "只落分支，不开 PR",
};

const MERGE_LABEL: Record<MergeAuthority, string> = {
  human: "每次合并都要人点头",
  agent: "绿灯即可自行合并",
};

/** 只在这两个都选齐时才把策略带出去；半声明当作没声明。 */
export function policyPayload(draft: DispatchPolicyDraft): {
  deliveryMode?: TaskDeliveryMode;
  mergeAuthority?: MergeAuthority;
} {
  if (!draft.mode || !draft.mergeAuthority) return {};
  return { deliveryMode: draft.mode, mergeAuthority: draft.mergeAuthority };
}

export function DispatchConfirmBar({
  draft,
  onChange,
  brief,
  onRewrite,
  readOnly = false,
  disabled = false,
}: {
  draft: DispatchPolicyDraft;
  onChange: (next: DispatchPolicyDraft) => void;
  /** 当前要派的任务书文本（草稿）。审计与重写都基于它。 */
  brief: string;
  /** 按四段模板重写后的文本交回调用方回填输入框。 */
  onRewrite: (text: string) => void;
  readOnly?: boolean;
  disabled?: boolean;
}) {
  const [auditOpen, setAuditOpen] = useState(false);
  const resolved = deliveryPolicyOrDefault({ mode: draft.mode, mergeAuthority: draft.mergeAuthority });
  const half = Boolean(draft.mode) !== Boolean(draft.mergeAuthority);
  const warnings = useMemo(() => (brief.trim().length === 0 ? [] : auditSliceBrief(brief)), [brief]);

  const selectClass =
    "h-6 rounded-[6px] border border-[#E1E6EE] bg-white px-1 text-[11px] leading-none text-[#374151] " +
    "focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[#8A90E8] disabled:opacity-50";

  return (
    <div className="mb-1.5 rounded-[8px] border border-[#EDEFF3] bg-[#FAFBFC] px-2 py-1.5">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="text-[10px] uppercase tracking-[0.06em] text-[#6B7280]">派活策略</span>
        <label className="flex items-center gap-1 text-[11px] text-[#4B5563]">
          交付形态
          <select
            className={selectClass}
            value={draft.mode}
            disabled={readOnly || disabled}
            onChange={(event) => onChange({ ...draft, mode: event.target.value as TaskDeliveryMode | "" })}
          >
            <option value="">按默认（canonical）</option>
            {TASK_DELIVERY_MODES.map((mode) => (
              <option key={mode} value={mode}>
                {mode} · {MODE_LABEL[mode]}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-1 text-[11px] text-[#4B5563]">
          合并权限
          <select
            className={selectClass}
            value={draft.mergeAuthority}
            disabled={readOnly || disabled}
            onChange={(event) =>
              onChange({ ...draft, mergeAuthority: event.target.value as MergeAuthority | "" })
            }
          >
            <option value="">按默认（human）</option>
            {MERGE_AUTHORITIES.map((authority) => (
              <option key={authority} value={authority}>
                {authority} · {MERGE_LABEL[authority]}
              </option>
            ))}
          </select>
        </label>
        {/* 未显式声明必须写出来：静默默认是本条要解决的唯一问题。 */}
        {half ? (
          <span role="alert" className="text-[11px] text-[#B42318]">
            半声明：两个要成对给，现在两个都不发（按默认走）
          </span>
        ) : resolved.explicit ? (
          <span className="font-mono text-[10px] text-[#047857]">已声明 · 会钉进任务文本</span>
        ) : (
          <span className="text-[11px] text-[#6B7280]">未显式声明，按默认（canonical + human）</span>
        )}
        {warnings.length > 0 ? (
          <button
            type="button"
            aria-expanded={auditOpen}
            onClick={() => setAuditOpen((value) => !value)}
            className="ml-auto rounded-[6px] border border-[#E1E6EE] px-1.5 py-0.5 text-[11px] leading-4 text-[#4B5563] hover:bg-[#F2F3F6]"
          >
            任务书检查：{warnings.length} 条提示 {auditOpen ? "▴" : "▾"}
          </button>
        ) : brief.trim().length > 0 ? (
          <span className="ml-auto text-[11px] text-[#047857]">任务书检查：无提示</span>
        ) : null}
      </div>
      {auditOpen && warnings.length > 0 ? (
        <div className="mt-1 border-t border-[#EDEFF3] pt-1">
          <ul className="space-y-0.5 text-[11px] leading-[1.5] text-[#4B5563]">
            {warnings.map((warning) => (
              <li key={warning} className="flex gap-1">
                <span aria-hidden="true" className="text-[#B45309]">
                  ·
                </span>
                <span>{warning}</span>
              </li>
            ))}
          </ul>
          <p className="mt-1 text-[10px] leading-[1.5] text-[#6B7280]">
            提示不阻断派活。但缺段的任务书会让 worker 自己补规格 —— 那是范围扩大的入口。
          </p>
          <button
            type="button"
            disabled={readOnly || disabled}
            title="把当前草稿放进意图段，规格留空待你补；安全边界与验收按已选策略生成"
            onClick={() =>
              onRewrite(
                buildTaskBrief({
                  taskId: "切片",
                  intent: brief,
                  spec: "（补：这次要建什么、明确不做什么）",
                  mode: resolved.policy.mode,
                  mergeAuthority: resolved.policy.mergeAuthority,
                }),
              )
            }
            className="mt-1 rounded-[6px] border border-[#C7CBF5] bg-[#F7F8FE] px-2 py-0.5 text-[11px] leading-4 text-[#4F46E5] hover:bg-[#EEF0FE] disabled:opacity-50"
          >
            按四段模板重写
          </button>
        </div>
      ) : null}
    </div>
  );
}
