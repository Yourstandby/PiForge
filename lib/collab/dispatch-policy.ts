/**
 * 派活策略的纯逻辑：三态判断（未声明 / 半声明 / 已声明）与出参整形。
 *
 * 为什么从组件里抽出来：\`policyChip\` 是这一行 UI 唯一真正有分支的地方，
 * 而 .tsx 在 node:test 里没法直接 import（没有 DOM、也不该为此引整套测试栈）。
 * 抽成无 UI 的模块之后，"半声明不发 / 未声明挂默认徽标 / 已声明去掉徽标"
 * 才能被真正的断言钉住，而不是靠 grep 源码字符串。
 */

import type { MergeAuthority, TaskDeliveryMode } from "./task-brief.ts";

export interface DispatchPolicyDraft {
  mode: TaskDeliveryMode | "";
  mergeAuthority: MergeAuthority | "";
}

export const EMPTY_POLICY: DispatchPolicyDraft = { mode: "", mergeAuthority: "" };

export const MODE_LABEL: Record<TaskDeliveryMode, string> = {
  canonical: "跑全量验收再开 PR",
  "direct-pr": "直接开 PR",
  "local-only": "只落分支，不开 PR",
};

export const MERGE_LABEL: Record<MergeAuthority, string> = {
  human: "每次合并都要人点头",
  agent: "绿灯即可自行合并",
};

/** 审计列表最多展开几条，多的收成「还有 N 条」。 */
export const AUDIT_PREVIEW = 6;

export const HALF_NOTE = "两个要成对给，现在按默认发";
export const AUDIT_NOTE = "提示不阻断派活；缺段的任务书会让 worker 自己补规格。";

export interface PolicyChip {
  /** 策略按钮上显示的值。 */
  text: string;
  /** 只有「未显式声明」才挂这枚徽标；已声明不挂。 */
  badge: "默认" | null;
  /** 半声明：只给了一个字段，两个都不发。 */
  half: boolean;
}

/**
 * 三态。
 *
 * 半声明排在未声明**之前**判断：只选了交付形态的人看到「未成对 + 琥珀提示」，
 * 才知道自己漏了一半，而不是以为已经「声明过了」。
 */
export function policyChip(draft: DispatchPolicyDraft): PolicyChip {
  const hasMode = Boolean(draft.mode);
  const hasMerge = Boolean(draft.mergeAuthority);
  if (hasMode !== hasMerge) return { text: "未成对", badge: null, half: true };
  if (!hasMode) return { text: "canonical / human", badge: "默认", half: false };
  return { text: draft.mode + " / " + draft.mergeAuthority, badge: null, half: false };
}

/** 只在这两个都选齐时才把策略带出去；半声明当作没声明（后端会拒半声明）。 */
export function policyPayload(draft: DispatchPolicyDraft): {
  deliveryMode?: TaskDeliveryMode;
  mergeAuthority?: MergeAuthority;
} {
  if (!draft.mode || !draft.mergeAuthority) return {};
  return { deliveryMode: draft.mode, mergeAuthority: draft.mergeAuthority };
}
