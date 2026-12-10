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
 *
 * 版式（2026-03 重做）：折叠态只留一行 22px 的辅助信息（无底色、无边框、11px）：
 *   派活策略  canonical / human  默认          任务书 3 条提示 ▾
 * 点策略值才在原地下方展开两组 .seg；不再是两个原生 select 混在 Tailwind 里。
 * 未声明 = 虚线描边 + 「默认」徽标；已声明 = 实心底；半声明 = 「未成对」+ 琥珀提示。
 */

import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import {
  MERGE_AUTHORITIES,
  TASK_DELIVERY_MODES,
  auditSliceBrief,
  buildTaskBrief,
  deliveryPolicyOrDefault,
} from "@/lib/collab/task-brief";


/**
 * 纯逻辑在 lib/collab/dispatch-policy.ts（可被 node:test 直接 import）。
 * 这里再导出一次：TaskThread 与既有调用方仍从本组件拿这几个名字。
 */
import {
  AUDIT_NOTE,
  AUDIT_PREVIEW,
  EMPTY_POLICY,
  HALF_NOTE,
  MERGE_LABEL,
  MODE_LABEL,
  policyChip,
  policyPayload,
  type DispatchPolicyDraft,
  type PolicyChip,
} from "@/lib/collab/dispatch-policy";

export { EMPTY_POLICY, HALF_NOTE, AUDIT_NOTE, AUDIT_PREVIEW, MERGE_LABEL, MODE_LABEL, policyChip, policyPayload };
export type { DispatchPolicyDraft, PolicyChip };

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
  const [policyOpen, setPolicyOpen] = useState(false);
  const [auditOpen, setAuditOpen] = useState(false);
  const policyButtonRef = useRef<HTMLButtonElement | null>(null);
  const modeGroupRef = useRef<HTMLDivElement | null>(null);
  const foldRef = useRef<HTMLDivElement | null>(null);

  const warnings = useMemo(() => (brief.trim().length === 0 ? [] : auditSliceBrief(brief)), [brief]);
  const chip = policyChip(draft);
  const locked = readOnly || disabled;

  /**
   * 重写用默认值兜底：未声明 / 半声明都按 canonical + human 生成。
   * 不能直接对半声明调 deliveryPolicyOrDefault —— 它按契约会抛（缺 merge authority），
   * 而这里的半声明是**要显示出来**的一个状态，不是异常。
   */
  const effective = useMemo(
    () =>
      draft.mode && draft.mergeAuthority
        ? deliveryPolicyOrDefault(draft).policy
        : deliveryPolicyOrDefault({ mode: "", mergeAuthority: "" }).policy,
    [draft],
  );

  // 打开就把焦点送进当前选中的那枚按钮（没有就第一枚，即「不声明」）。
  useEffect(() => {
    if (!policyOpen) return;
    const group = modeGroupRef.current;
    if (!group) return;
    const selected = group.querySelector<HTMLButtonElement>('button[aria-pressed="true"]');
    /* 只读/发送中时组里的按钮是 disabled，focus() 打在 disabled 元素上是 no-op ——
       那时把焦点交给面板本身（tabIndex=-1），否则 Esc 收不到、焦点落回 body。 */
    const target = selected ?? group.querySelector<HTMLButtonElement>("button");
    if (target && !target.disabled) target.focus();
    else foldRef.current?.focus();
  }, [policyOpen]);

  const closePolicy = () => {
    setPolicyOpen(false);
    policyButtonRef.current?.focus();
  };

  const onPanelKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    closePolicy();
  };

  /**
   * 只读 / 发送中时按钮**不 disabled**：查看不是修改。
   *
   * 语义（canonical 是跑全量验收还是直接开 PR）只活在 title 与展开面板里，
   * 把按钮禁掉等于「只读时连它是什么意思都查不到」；而 disabled 元素在部分浏览器
   * 连 tooltip 都不弹。真正的修改闸门放在面板里面的每组按钮上。
   */
  const policyTitle = readOnly
    ? "只读：可以展开看语义，但策略不能再改"
    : disabled
      ? "发送中：可以先看，等这次派活完成再改"
      : "点开选择交付形态与合并权限（两个都选才生效）";

  return (
    <div className="dispatch-bar">
      <div className="dispatch-meta">
        <span className="dispatch-label">派活策略</span>
        <button
          ref={policyButtonRef}
          type="button"
          className="dispatch-policy"
          data-state={chip.half ? "half" : chip.badge ? "default" : "declared"}
          aria-expanded={policyOpen}
          aria-disabled={locked || undefined}
          title={policyTitle}
          onClick={() => setPolicyOpen((open) => !open)}
        >
          <span className="dispatch-policy-value">{chip.text}</span>
          {chip.badge ? <span className="dispatch-badge">{chip.badge}</span> : null}
        </button>
        {chip.half ? <span className="dispatch-half">{HALF_NOTE}</span> : null}
        {warnings.length > 0 ? (
          <button
            type="button"
            className="dispatch-audit"
            aria-expanded={auditOpen}
            onClick={() => setAuditOpen((open) => !open)}
          >
            任务书 {warnings.length} 条提示
            <span aria-hidden="true" className="dispatch-caret">
              {auditOpen ? "▴" : "▾"}
            </span>
          </button>
        ) : brief.trim().length > 0 ? (
          <span className="dispatch-audit-idle">任务书检查通过</span>
        ) : null}
      </div>

      {policyOpen ? (
        <div className="dispatch-fold" ref={foldRef} tabIndex={-1} onKeyDown={onPanelKeyDown}>
          <div className="dispatch-group" role="group" aria-label="交付形态">
            <span className="dispatch-group-label">交付形态</span>
            <div className="seg" ref={modeGroupRef}>
              <button
                type="button"
                disabled={locked}
                aria-pressed={draft.mode === ""}
                onClick={() => onChange({ ...draft, mode: "" })}
              >
                不声明
              </button>
              {TASK_DELIVERY_MODES.map((mode) => (
                <button
                  key={mode}
                  type="button"
                  disabled={locked}
                  title={MODE_LABEL[mode]}
                  aria-pressed={draft.mode === mode}
                  onClick={() => onChange({ ...draft, mode })}
                >
                  {mode}
                </button>
              ))}
            </div>
          </div>
          <div className="dispatch-group" role="group" aria-label="合并权限">
            <span className="dispatch-group-label">合并权限</span>
            <div className="seg">
              <button
                type="button"
                disabled={locked}
                aria-pressed={draft.mergeAuthority === ""}
                onClick={() => onChange({ ...draft, mergeAuthority: "" })}
              >
                不声明
              </button>
              {MERGE_AUTHORITIES.map((authority) => (
                <button
                  key={authority}
                  type="button"
                  disabled={locked}
                  title={MERGE_LABEL[authority]}
                  aria-pressed={draft.mergeAuthority === authority}
                  onClick={() => onChange({ ...draft, mergeAuthority: authority })}
                >
                  {authority}
                </button>
              ))}
            </div>
          </div>
        </div>
      ) : null}

      {auditOpen && warnings.length > 0 ? (
        <div className="dispatch-audit-panel">
          <ul className="dispatch-audit-list">
            {warnings.slice(0, AUDIT_PREVIEW).map((warning, index) => (
              <li key={index + ":" + warning}>
                <span aria-hidden="true" className="dispatch-bullet">
                  ·
                </span>
                <span>{warning}</span>
              </li>
            ))}
          </ul>
          {warnings.length > AUDIT_PREVIEW ? (
            <p className="dispatch-more">还有 {warnings.length - AUDIT_PREVIEW} 条</p>
          ) : null}
          <p className="dispatch-note">{AUDIT_NOTE}</p>
          <button
            type="button"
            className="dispatch-rewrite"
            disabled={locked}
            title="把当前草稿放进意图段，规格留空待你补；安全边界与验收按已选策略生成"
            onClick={() =>
              onRewrite(
                buildTaskBrief({
                  taskId: "切片",
                  intent: brief,
                  spec: "（补：这次要建什么、明确不做什么）",
                  mode: effective.mode,
                  mergeAuthority: effective.mergeAuthority,
                }),
              )
            }
          >
            按四段模板重写
          </button>
        </div>
      ) : null}
    </div>
  );
}
