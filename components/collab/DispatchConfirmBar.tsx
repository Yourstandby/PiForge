"use client";

/**
 * 输入框工具行里的「派活策略 + 任务书审计」。
 *
 * 版式纪律（顶端约束，先读这段再改）：
 *   1. **只占一排**。展开态是浮层（绝对定位、向上弹出），不许在流内长高 ——
 *      否则「写黑板」会跟着往下跳，输入区占比被挤压，人刚打完字就找不到按钮。
 *   2. **一层只留一个视觉主导项**：这一排里只有「写黑板」是实心主按钮，
 *      策略 chip 是唯一带边界的元信息，类型 chips 与审计入口都是纯文字。
 *   3. **一个维度占一行**：交付形态 4 项、合并权限 3 项各自竖排，不再把 7 个控件连成一串；
 *      每项把语义写在名字旁边（canonical 是跑全量验收还是直接开 PR），不藏在 title 里。
 *   4. 三态靠形状与文字区分，不只靠颜色：未声明 = 虚线描边 + 「默认」徽标；
 *      已声明 = 实心底；半声明 = 值位置直接写「未成对」+ 琥珀一句。
 */

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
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

export const POLICY_PANEL_ID = "dispatch-policy-panel";
export const AUDIT_PANEL_ID = "dispatch-audit-panel";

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
  /* 两个浮层互斥：同时开两个会把上半屏铺满，而且它们回答的是同一个问题（这次怎么发）。 */
  const [open, setOpen] = useState<"policy" | "audit" | null>(null);
  const rootRef = useRef<HTMLSpanElement | null>(null);
  const policyButtonRef = useRef<HTMLButtonElement | null>(null);
  const auditButtonRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const firstOptionRef = useRef<HTMLButtonElement | null>(null);

  const warnings = useMemo(() => (brief.trim().length === 0 ? [] : auditSliceBrief(brief)), [brief]);
  const chip = policyChip(draft);
  const locked = readOnly || disabled;
  const policyOpen = open === "policy";
  const auditOpen = open === "audit";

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

  const close = useCallback((panel: "policy" | "audit") => {
    setOpen(null);
    /* 焦点还给触发它的那枚 chip：落在 body 上等于键盘用户被踢出上下文。 */
    (panel === "policy" ? policyButtonRef : auditButtonRef).current?.focus();
  }, []);

  /* 打开就把焦点送进浮层。只读/发送中时选项是 disabled，focus() 在 disabled 上是
     no-op —— 那时把焦点交给面板本身（tabIndex=-1），否则 Esc 收不到。 */
  useEffect(() => {
    if (!open) return;
    const target = firstOptionRef.current;
    if (target && !target.disabled) target.focus();
    else panelRef.current?.focus();
  }, [open]);

  /**
   * 面板可能因为「内容没了」而消失（例如把草稿删空 → 审计提示归零）。
   * 这时必须把状态一起清零：否则 `open` 还停在 "audit"，等用户重新打字产生提示，
   * 面板会自己弹出来；而且焦点此刻在已卸载的面板里，会掉到 body。
   */
  useEffect(() => {
    if (open === "audit" && warnings.length === 0) setOpen(null);
  }, [open, warnings.length]);

  /* 点外面收起来：工具栏里的浮层挡住输入框时，人多半是想继续打字。 */
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(null);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open]);

  const onPanelKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    close(open === "audit" ? "audit" : "policy");
  };

  /**
   * 只读 / 发送中时策略 chip **不 disabled**：查看不是修改。
   *
   * 语义（canonical 是跑全量验收还是直接开 PR）只活在浮层里，把 chip 禁掉等于
   * 「只读时连它是什么意思都查不到」；而 disabled 元素在部分浏览器连 tooltip 都不弹。
   * 真正的修改闸门放在浮层里的每一枚选项上。
   */
  const policyTitle = readOnly
    ? "只读：可以展开看语义，但策略不能再改"
    : disabled
      ? "发送中：可以先看，等这次派活完成再改"
      : "交付形态 × 合并权限（两个都选才生效，成对发给 Host）";

  return (
    /* Esc 挂在整组的容器上：焦点可能已经被 Shift+Tab 移回 chip，那时面板自己的
       onKeyDown 收不到事件 —— 挂在祖先上，两种焦点位置都能关。 */
    <span className="dispatch" ref={rootRef} onKeyDown={onPanelKeyDown}>
      <button
        ref={policyButtonRef}
        type="button"
        className="dispatch-policy"
        data-state={chip.half ? "half" : chip.badge ? "default" : "declared"}
        aria-expanded={policyOpen}
        aria-controls={POLICY_PANEL_ID}
        title={policyTitle}
        onClick={() => setOpen((current) => (current === "policy" ? null : "policy"))}
      >
        <span className="dispatch-policy-key">派活</span>
        <span className="dispatch-policy-value">{chip.text}</span>
        {chip.badge ? <span className="dispatch-badge">{chip.badge}</span> : null}
      </button>

      {warnings.length > 0 ? (
        <button
          ref={auditButtonRef}
          type="button"
          className="dispatch-audit"
          aria-expanded={auditOpen}
          aria-controls={AUDIT_PANEL_ID}
          onClick={() => setOpen((current) => (current === "audit" ? null : "audit"))}
        >
          任务书 {warnings.length} 条
          <span aria-hidden="true" className="dispatch-caret">
            {auditOpen ? "▴" : "▾"}
          </span>
        </button>
      ) : brief.trim().length > 0 ? (
        <span className="dispatch-audit-idle">任务书检查通过</span>
      ) : null}

      {policyOpen ? (
        <div
          id={POLICY_PANEL_ID}
          ref={panelRef}
          className="dispatch-flyout"
          role="group"
          aria-label="派活策略"
          tabIndex={-1}
          onKeyDown={onPanelKeyDown}
        >
          <p className="dispatch-group-label">交付形态</p>
          <div className="dispatch-options">
            <button
              ref={firstOptionRef}
              type="button"
              className="dispatch-option"
              disabled={locked}
              aria-pressed={draft.mode === ""}
              onClick={() => onChange({ ...draft, mode: "" })}
            >
              <span className="dispatch-option-name">不声明</span>
              <span className="dispatch-option-hint">按默认 canonical</span>
            </button>
            {TASK_DELIVERY_MODES.map((mode) => (
              <button
                key={mode}
                type="button"
                className="dispatch-option"
                disabled={locked}
                aria-pressed={draft.mode === mode}
                onClick={() => onChange({ ...draft, mode })}
              >
                <span className="dispatch-option-name">{mode}</span>
                <span className="dispatch-option-hint">{MODE_LABEL[mode]}</span>
              </button>
            ))}
          </div>

          <p className="dispatch-group-label dispatch-group-label-second">合并权限</p>
          <div className="dispatch-options">
            <button
              type="button"
              className="dispatch-option"
              disabled={locked}
              aria-pressed={draft.mergeAuthority === ""}
              onClick={() => onChange({ ...draft, mergeAuthority: "" })}
            >
              <span className="dispatch-option-name">不声明</span>
              <span className="dispatch-option-hint">按默认 human</span>
            </button>
            {MERGE_AUTHORITIES.map((authority) => (
              <button
                key={authority}
                type="button"
                className="dispatch-option"
                disabled={locked}
                aria-pressed={draft.mergeAuthority === authority}
                onClick={() => onChange({ ...draft, mergeAuthority: authority })}
              >
                <span className="dispatch-option-name">{authority}</span>
                <span className="dispatch-option-hint">{MERGE_LABEL[authority]}</span>
              </button>
            ))}
          </div>

          {chip.half ? <p className="dispatch-half">{HALF_NOTE}</p> : null}
        </div>
      ) : null}

      {auditOpen && warnings.length > 0 ? (
        <div
          id={AUDIT_PANEL_ID}
          ref={panelRef}
          className="dispatch-flyout dispatch-flyout-end"
          role="group"
          aria-label="任务书检查"
          tabIndex={-1}
          onKeyDown={onPanelKeyDown}
        >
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
    </span>
  );
}
