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
  /**
   * 还差证据的席位（name + 原因）。可选：老调用方不传时退回「nudge」。
   *
   * 由调用方从 view.agents 里筛 unverified 得来 —— 这里不引 model 的整条派生链，
   * 只收一个已经算好的列表，规则本身能被单测锁住。
   */
  unverifiedSeats?: readonly { name: string; reason: string }[];
  /**
   * 空板判定用的两个数：在场的人（含空位席）与已发出的指令条数。
   *
   * 可选：老调用方不传时按「有人」处理（保守，不改旧结论）。见 gateFixDraft 的 wait 分支。
   */
  board?: { people: number; dispatches: number };
}

/**
 * - answer-question：卡在 quiet —— 先把那条提问答了（detail 是提问原文，答不到点上等于没答）
 * - ask-review：卡在 reviewed —— 叫另一个席位去看，而不是催作者再跑一遍
 * - nudge：其余（deliver 等）—— 原样催一次，key 用来防连点重复派发
 * - wait：只有 idle 在卡 —— 这一条**没有可发的动作**，见 gateFixDraft 里的注释
 * - ask-verify：卡在 verify —— 点名是哪个席位没通过、差什么证据，让那个席位自己补
 */
export type GateFixDraft =
  | { kind: "answer-question"; detail: string }
  /** 还没开工：一条指令都发过、也没人在跑。催办与等都没意义，该先派活。 */
  | { kind: "recruit"; ids: GateConditionId[]; key: string }
  | { kind: "ask-review"; value: string }
  | { kind: "nudge"; ids: GateConditionId[]; key: string }
  | { kind: "wait"; ids: GateConditionId[]; key: string }
  | { kind: "ask-verify"; detail: string };

export function gateFixDraft(view: GateFixView): GateFixDraft {
  const first = view.gate.blockedBy[0];
  if (first === "quiet") {
    const open = view.triage.find((signal) => signal.code === "open-question");
    /* detail 可选：拿不到原文时交空串，别让组件拼出字面量 "undefined"。 */
    if (open) return { kind: "answer-question", detail: open.detail ?? "" };
  }
  /**
   * 卡在 verify：这些人**能自己修**，前提是知道是谁、差什么。
   *
   * 以前只会发一句「请补齐」，人不回头看右栏就不知道是哪个席位报了失败、哪条命令；
   * 于是同一句话被反复发进板子（黑板 #13 的来路）。这里把「席位 + 原因」摆出来，
   * 让那个席位自己重跑一次校验 —— 这是唯一能真正让这条条件变绿的动作。
   */
  if (first === "verify" && (view.unverifiedSeats?.length ?? 0) > 0) {
    const seats = view.unverifiedSeats!;
    return {
      kind: "ask-verify",
      detail: seats.slice(0, 3).map((seat) => seat.name + "：" + seat.reason).join(" · "),
    };
  }
  if (first === "reviewed") {
    const pending = view.gate.conditions.find((condition) => condition.id === "reviewed");
    return { kind: "ask-review", value: pending?.value ?? "" };
  }
  /**
   * 只剩 idle 在卡：**一个字都不该发**。
   *
   * 「没有运行中的 Agent」与派活互斥：发一条催办就是把主 Agent 叫起来，它一跑，
   * idle 立刻又变红 —— 叫醒自己只为让条件更红。板上于是长出一串
   * 「gate 还阻塞在这些条件上，请补齐：… 没有运行中的 Agent」的自指记录，
   * 人每点一次「解除阻塞」只是把这条再刷一遍（黑板 #7 就是这么来的）。
   *
   * 唯一能解 idle 的动作是「等正在跑的席位自己跑完」，它不需要任何指令。
   * 所以这里返回 wait：组件据此只给说明，不写板、不唤醒。混着其它条件时照常催。
   */
  if (first === "idle" && view.gate.blockedBy.every((id) => id === "idle")) {
    return { kind: "wait", ids: ["idle"], key: "idle" };
  }
  /**
   * 刚开始的一轮：一条指令都没发出去。deliver 在这时候红着不是"缺交付"，是"还没派活"。
   *
   * 上一版对这种空板照样发 nudge —— 催办本身就是一条黑板记录，它让
   * 「没有未决提问 / 没有运行中的 Agent」继续算绿，唯一的红点 deliver 纹丝不动，
   * 人点一次只是往板子上多写一句话，条件一条也没变绿。真正能让它变绿的动作只有一个：
   * 派一个活出去（写 assign/claim/command，或者在输入框直接派活）。
   */
  if ((view.board?.dispatches ?? 0) === 0 && view.gate.blockedBy.includes("deliver")) {
    return { kind: "recruit", ids: [...view.gate.blockedBy], key: "recruit" };
  }
  const ids = [...view.gate.blockedBy];
  return { kind: "nudge", ids, key: ids.join("|") };
}
