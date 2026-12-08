/**
 * 「解除阻塞」该发什么：按 gate 上**第一个**未通过的条件分流。
 *
 * 为什么从 CollabSurface 里搬出来：这条分支第一次写就写错过 —— 无论卡在哪一条都发
 * 同一句催办，于是卡在 quiet 时人去又交了一次东西、卡在 deliver 时人去回了一句问话。
 * 分流之后「人看到的下一步」与「Gate 上红着的那一行」必须严格对应，这是规则，不是
 * 组件里的排版细节；规则能被单独锁住，组件才敢继续改。
 *
 * 分流只管**决定**发哪种指令，文案与 i18n 留在组件（这里不引任何 React / i18n）。
 */
import type { CollabGateCondition, CollabTriageSignal, GateConditionId } from "./model.ts";

/** 只依赖 view 的两块：gate 的阻塞项与 triage 的提问。 */
export interface GateFixView {
  gate: {
    conditions: readonly CollabGateCondition[];
    blockedBy: readonly GateConditionId[];
  };
  triage: readonly CollabTriageSignal[];
}

/**
 * - answer-question：卡在 quiet —— 先把那条提问答了（detail 是提问原文，答不到点上等于没答）
 * - ask-review：卡在 reviewed —— 叫另一个席位去看，而不是催作者再跑一遍
 * - nudge：其余（deliver 等）—— 原样催一次，key 用来防连点重复派发
 */
export type GateFixDraft =
  | { kind: "answer-question"; detail: string }
  | { kind: "ask-review"; value: string }
  | { kind: "nudge"; ids: GateConditionId[]; key: string };

export function gateFixDraft(view: GateFixView): GateFixDraft {
  const first = view.gate.blockedBy[0];
  if (first === "quiet") {
    const open = view.triage.find((signal) => signal.code === "open-question");
    /* detail 可选：拿不到原文时交空串，别让组件拼出字面量 "undefined"。 */
    if (open) return { kind: "answer-question", detail: open.detail ?? "" };
  }
  if (first === "reviewed") {
    const pending = view.gate.conditions.find((condition) => condition.id === "reviewed");
    return { kind: "ask-review", value: pending?.value ?? "" };
  }
  const ids = [...view.gate.blockedBy];
  return { kind: "nudge", ids, key: ids.join("|") };
}
