/**
 * PromptAssessor：把候选交给模型研判，再把回答折回域里（对应上游 MasterAssessor 的收窄版）。
 *
 * 三条纪律：
 *   1. **模型只出结论，不执行**：它返回一个 JSON，别无他用；
 *   2. **不可读的输出算"未完成"，不算"忽略"**：unavailable 会留在决定记录里被人看到，
 *      ignore 则会静静消失——把 bug 藏起来比报错更贵；
 *   3. **observe 模式在这里不特殊处理**：交给 `assessmentOutcome`，一处判断，两个入口共用。
 *
 * 注入 `complete` 而不是直接调模型：这样面板、CLI、测试可以各用各的，评测也能离线跑。
 */
import type {
  AssessmentOutcome,
  Assessor,
  Candidate,
  Engine,
  Policy,
  Trigger,
} from "../../packages/superagent-core/src/core/index.ts";
import { assessmentOutcome } from "./policy.ts";

export interface AssessorOptions {
  /** 一次模型调用：给提示词，拿回文本。抛错由这里兜住，变成 unavailable。 */
  complete: (prompt: string) => Promise<string>;
  policy: () => Policy;
  engine: () => Engine;
  log?: (message: string) => void;
  /** 提示词里最多放几条 Trigger / 几张工单，防止上下文被历史撑爆。 */
  maxTriggers?: number;
  maxTickets?: number;
}

/** 提示词的边界：这是给人读的路由单，不是全文仓库。 */
const TEXT_LIMIT = 1_500;

export class PromptAssessor implements Assessor {
  private readonly options: AssessorOptions;
  private readonly inFlight = new Map<string, Promise<void>>();

  constructor(options: AssessorOptions) {
    this.options = options;
  }

  /** 排队研判一张候选；同一 evalId 重复投递只跑一次。 */
  request(candidate: Candidate): void {
    if (this.inFlight.has(candidate.evalId)) return;
    const work = this.run(candidate).catch((error: unknown) => {
      this.options.log?.(`研判 ${candidate.evalId} 失败: ${String(error)}`);
    }).finally(() => { this.inFlight.delete(candidate.evalId); });
    this.inFlight.set(candidate.evalId, work);
  }

  /** Eval 结束时（不管有没有结论）清掉占位。 */
  release(evalId: string): void {
    this.inFlight.delete(evalId);
  }

  /** 等所有在跑的研判结束；测试与关停用。 */
  async idle(): Promise<void> {
    await Promise.all([...this.inFlight.values()]);
  }

  private async run(candidate: Candidate): Promise<void> {
    const primary = candidate.triggers[0];
    if (!primary) return;
    let text: string;
    try {
      text = await this.options.complete(buildPrompt(candidate, this.options));
    } catch (error) {
      this.decide(primary, { kind: "unavailable", reason: `模型调用失败: ${String(error)}` });
      return;
    }
    const outcome = parseAssessment(text);
    const final = assessmentOutcome(outcome, this.options.policy(), candidate.strength);
    this.decide(primary, final);
  }

  private decide(primary: Trigger, outcome: AssessmentOutcome): void {
    try {
      this.options.engine().decide(primary.id, outcome);
    } catch (error) {
      this.options.log?.(`记录决定失败（${primary.id}）: ${String(error)}`);
    }
  }
}

/** 拼提示词：给的是事实，不给的是权威。 */
export function buildPrompt(candidate: Candidate, options: Pick<AssessorOptions, "maxTriggers" | "maxTickets"> = {}): string {
  const maxTriggers = options.maxTriggers ?? 10;
  const maxTickets = options.maxTickets ?? 10;
  const triggers = candidate.triggers.slice(0, maxTriggers).map((trigger) => [
    `- [${trigger.id}] ${trigger.at} ${trigger.human ? "人" : "机器人"}:${trigger.actor.id}${trigger.addressed ? `（@ 了 agent：${trigger.addressed}）` : ""}`,
    `  ${clip(trigger.text)}`,
  ].join("\n")).join("\n");
  const tickets = candidate.tickets.slice(0, maxTickets).map((ticket) => {
    const state = ticket.ended ? `已结束（${ticket.ended.outcome}）` : "进行中";
    return `- [${ticket.id}] ${ticket.title} —— ${state}`;
  }).join("\n") || "（无）";

  return [
    "你是这个仓库的路由员。判断这条讨论是否需要开一张工单来做。",
    "",
    `本批强度：${candidate.strength}（explicit = 人明确要求；inferred = 推断出来的候选）`,
    `Policy 版本：${candidate.policyVersion}`,
    "",
    "## 讨论（按时间）",
    triggers || "（空）",
    "",
    "## 这条线上的工单（含已结束的，避免重复接单）",
    tickets,
    "",
    "## 输出",
    "只输出一个 JSON 对象，不要解释、不要 markdown 代码块：",
    '{"kind":"accept","title":"一句话说清做什么","scope":"允许改动的范围","rules":["命中的规则 id"],"note":"给执行者的一句话","acknowledgement":"回给提需求的人的一句话","reason":"为什么接"}',
    '{"kind":"ignore","reason":"为什么不做"}',
    '{"kind":"stop","ticketId":"要停的工单 id","reason":"为什么停"}',
    '{"kind":"unavailable","reason":"信息不足，无法判断"}',
    "拿不准就 ignore；不要臆测需求；不要输出任何执行动作。",
  ].join("\n");
}

/**
 * 解析模型输出。能从噪声里捞出第一个 JSON 对象（模型常带一句前言或代码块），
 * 捞不到或结构不对就是 unavailable——**不静默降级成 ignore**。
 */
export function parseAssessment(text: string): AssessmentOutcome {
  const json = firstJsonObject(text);
  if (!json) return { kind: "unavailable", reason: "模型没有给出可解析的 JSON" };
  const value = json as Record<string, unknown>;
  const reason = typeof value.reason === "string" ? value.reason : "modelAssessment";
  const kind = value.kind;
  if (kind === "ignore") return { kind: "ignore", reason };
  if (kind === "unavailable") return { kind: "unavailable", reason };
  if (kind === "stop") {
    const ticketId = typeof value.ticketId === "string" ? value.ticketId : "";
    if (!ticketId) return { kind: "unavailable", reason: "stop 没有给 ticketId" };
    return { kind: "stop", ticketId, reason };
  }
  if (kind === "accept") {
    const title = typeof value.title === "string" ? value.title.trim() : "";
    const scope = typeof value.scope === "string" ? value.scope.trim() : "";
    if (!title || !scope) return { kind: "unavailable", reason: "accept 缺少 title 或 scope" };
    const rules = Array.isArray(value.rules) ? value.rules.filter((rule): rule is string => typeof rule === "string") : undefined;
    return {
      kind: "accept",
      title,
      scope,
      reason,
      ...(rules?.length ? { rules } : {}),
      ...(typeof value.note === "string" ? { note: value.note } : {}),
      ...(typeof value.acknowledgement === "string" ? { acknowledgement: value.acknowledgement } : {}),
      ...(typeof value.name === "string" ? { name: value.name } : {}),
      audit: { raw: clip(text, 2_000) },
    };
  }
  return { kind: "unavailable", reason: `不认识的 kind: ${String(kind)}` };
}

/** 从任意文本里抓第一个平衡的 JSON 对象；抓不到返回 undefined。 */
function firstJsonObject(text: string): unknown {
  const start = text.indexOf("{");
  if (start === -1) return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const char = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(start, i + 1));
        } catch {
          return undefined;
        }
      }
    }
  }
  return undefined;
}

function clip(text: string, limit = TEXT_LIMIT): string {
  const trimmed = (text ?? "").trim();
  return trimmed.length > limit ? `${trimmed.slice(0, limit)}…` : trimmed;
}
