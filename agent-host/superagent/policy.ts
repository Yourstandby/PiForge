/**
 * Policy：谁能发起工作、以什么强度、在哪个接收范围（docs/002 的移植）。
 *
 * 三层判断，顺序不能换：
 *   1. 机器人 → 最多 inferred 候选，且必须在 bot 名单里；
 *   2. 人 @ 了 agent 且在名单上 → explicit（不需要研判是否该做）；
 *   3. 人的其他消息 → 看 admission 表这一格：explicit / inferred / ignore。
 *
 * `observe` 模式不是"不判断"，而是"判断了不执行"：`assessmentOutcome` 会把推断出来的
 * accept 转成一条 `would_accept` 的 ignore 记录，面板上能逐条看它会接什么单。
 */
import type {
  AssessmentOutcome,
  GateResult,
  Mandate,
  Policy,
  ScopeResult,
  SourceScope,
  Strength,
  Thread,
  Ticket,
  Trigger,
} from "../../packages/superagent-core/src/core/index.ts";

export type AcceptMode = "off" | "observe" | "auto";

/** admission 表的一行：三种发送者 × 三种结论。 */
export interface AdmissionRow {
  /** 在名单上、但没 @ agent。 */
  listedUnaddressed: "inferred" | "ignore";
  /** 不在名单上、@ 了 agent。 */
  unlistedAddressed: "explicit" | "inferred" | "ignore";
  /** 不在名单上、也没 @。 */
  unlistedUnaddressed: "inferred" | "ignore";
}

export interface PolicyRules {
  version: string;
  paused?: boolean;
  acceptMode: AcceptMode;
  /** 允许发起工作的人（该 Source 自己的身份，不跨 Source 映射）。 */
  allowed: readonly string[];
  /** 可以产生 inferred 候选的机器人。 */
  bots?: readonly string[];
  /** 启用中的规则 id；`admitsInferred` 要求命中的规则都在这里。 */
  enabledRules?: readonly string[];
  /** 按接收范围（admission 表的行）给格；缺省用 `defaultAdmission`。 */
  admission?: Record<string, AdmissionRow>;
  /** Eval 的超时毫秒数。 */
  evalTimeoutMs?: number;
}

/** 默认格：与面板一致——名单上的人不 @ 也算推断，陌生人 @ 了才给明确请求。 */
export const defaultAdmission: AdmissionRow = {
  listedUnaddressed: "inferred",
  unlistedAddressed: "ignore",
  unlistedUnaddressed: "ignore",
};

const strengthOf = (cell: "explicit" | "inferred" | "ignore"): Strength | undefined =>
  cell === "ignore" ? undefined : cell;

/**
 * 由设置生成一个无状态 Policy；每次用时现建，不缓存，避免"改了规则但旧对象还在跑"。
 * `scope` 提供 Trigger 的接收范围（admission 表的行）与"是否在观察范围"。
 */
export function createPolicy(rules: PolicyRules, scope: SourceScope): Policy {
  const admission = rules.admission ?? {};
  const bots = new Set(rules.bots ?? []);
  const allowed = new Set(rules.allowed);
  const enabled = new Set(rules.enabledRules ?? []);
  const mode = rules.acceptMode;
  const cellFor = (result: ScopeResult): AdmissionRow => (result.listened && result.row && admission[result.row]) || defaultAdmission;

  const admit = (strength: Strength | undefined, basis: Mandate["basis"]): GateResult =>
    strength ? { admissible: true, strength, basis } : { admissible: false, reason: "admission_ignored" };

  return {
    version: rules.version,
    paused: rules.paused ?? false,
    evalTimeoutMs: rules.evalTimeoutMs ?? 15 * 60_000,

    gate(trigger: Trigger, thread: Thread, tickets: Ticket[]): GateResult {
      const result = scope.scope({ source: trigger.source, meta: trigger.meta });
      if (!result.listened) return { admissible: false, reason: "not_listened" };
      const cell = cellFor(result);
      const row = result.listened ? result.row : undefined;
      const observation = { mode } as const;

      // 1. 机器人：只能是 inferred 候选，且必须在名单里。
      if (!trigger.human) {
        if (!bots.has(trigger.actor.id) || !(trigger.addressed || result.observed)) {
          return { admissible: false, reason: "not_human" };
        }
        if (mode === "off") return { admissible: false, reason: "admission_ignored" };
        return { admissible: true, strength: "inferred", basis: { via: "bot", addressed: trigger.addressed, observation, ...(row ? { row } : {}) } };
      }

      // 2. 名单上的人 @ 了 agent：明确请求，任何模式都成立。
      if (allowed.has(trigger.actor.id) && trigger.addressed) {
        return { admissible: true, strength: "explicit", basis: { via: "addressed", addressed: trigger.addressed, sender: trigger.actor.id, ...(row ? { row } : {}) } };
      }

      // 3. 这条 Thread 上已经有活人：跟进它，比"陌生请求"强一档。
      const followup = tickets.some((ticket) => !ticket.ended) || tickets.length > 0;
      if (followup) {
        const listed = allowed.has(trigger.actor.id);
        if (listed) {
          return { admissible: true, strength: "explicit", basis: { via: "followup", sender: trigger.actor.id, ...(row ? { row } : {}) } };
        }
        // 陌生人跟进已有工单：按他这一格判（@ 了用 unlistedAddressed，没 @ 用 unlistedUnaddressed）。
        const followupCell = trigger.addressed ? "unlistedAddressed" : "unlistedUnaddressed";
        const strength = strengthOf(cell[followupCell]);
        if (!strength) return { admissible: false, reason: "admission_ignored" };
        if (strength === "inferred" && mode === "off") return { admissible: false, reason: "admission_ignored" };
        return admit(strength, { via: "admission", cell: followupCell, addressed: trigger.addressed, observation, ...(row ? { row } : {}) });
      }

      // 4. 全新 Thread：完全看 admission 表。
      const listed = allowed.has(trigger.actor.id);
      const cellName = listed
        ? "listedUnaddressed"
        : trigger.addressed
          ? "unlistedAddressed"
          : "unlistedUnaddressed";
      const strength = strengthOf(cell[cellName]);
      if (!strength) return { admissible: false, reason: "admission_ignored" };
      if (strength === "inferred" && mode === "off") return { admissible: false, reason: "admission_ignored" };
      if (listed && trigger.addressed) {
        return { admissible: true, strength: "explicit", basis: { via: "listed", addressed: trigger.addressed, ...(row ? { row } : {}) } };
      }
      return admit(strength, { via: "admission", cell: cellName, addressed: trigger.addressed, observation, ...(row ? { row } : {}) });
    },

    /** Mandate 还能不能立住：人还在名单上 / 机器人还在名单里 / 那一格没变成 ignore。 */
    revalidate(mandate: Mandate): boolean {
      const basis = mandate.basis;
      if (basis.via === "addressed" || basis.via === "listed" || basis.via === "followup") {
        return allowed.has(mandate.actor.id);
      }
      if (basis.via === "bot") return bots.has(mandate.actor.id) && mode !== "off";
      const row: AdmissionRow | undefined = basis.row ? admission[basis.row] : undefined;
      return strengthOf((row ?? defaultAdmission)[basis.cell]) !== undefined;
    },

    /** 只有 auto 模式、且研判命中的每条规则都还启用，才允许把 inferred 真的接单。 */
    admitsInferred(matched: readonly string[]): boolean {
      return mode === "auto" && matched.length > 0 && matched.every((rule) => enabled.has(rule));
    },
  };
}

/**
 * 研判结果 → 域里的结果。`observe` 模式在这里落地：推断出来的 accept 变成
 * 一条 ignore，理由 `would_accept`，audit 里留着它本来要接的单。
 */
export function assessmentOutcome(
  assessment: AssessmentOutcome,
  policy: Policy,
  strength: Strength,
): AssessmentOutcome {
  if (assessment.kind !== "accept" || strength !== "inferred") return assessment;
  const rules = assessment.rules ?? [];
  if (policy.admitsInferred(rules)) return assessment;
  return {
    kind: "ignore",
    reason: "would_accept",
    audit: { wouldAccept: { title: assessment.title, scope: assessment.scope, rules }, policyVersion: policy.version },
  };
}
