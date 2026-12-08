/**
 * 子 Agent 报告的解析：把 runner 拼出来的那条文本还原成结构。
 *
 * 与 subagent-prompt.ts 的 FINAL_REPLY_CONTRACT 一一对应——契约写在哪、解析就放哪，
 * 免得「改了 prompt 忘了解析」变成两处漂移。
 *
 * 形状：`Sub-agent "x" completed.\n{JSON}\nVerification: UNVERIFIED — …`。
 * 任何一步解析失败都退回原文：远端输出是不可信输入，宁可显示日志也不猜结论。
 */

export type SubagentReportVerdict = "success" | "failed" | "need_help";

export interface SubagentReportView {
  /** 解析不出 status 就是 null：不假装知道远端干成了没有。 */
  verdict: SubagentReportVerdict | null;
  conclusion: string;
  keyChanges: string[];
  /** `evidence`：父 Agent 复核结论用的可复现依据（`path:line` 或命令输出行）。 */
  evidence: string[];
  /** `ruled_out`：子 Agent 试过并放弃的方向，父重派时靠它避免走回头路。 */
  ruledOut: string[];
  nextSteps: string;
  errorTrace: string;
  /** 子会话自己声明的验证结论；没有落款就是 null。 */
  verified: boolean | null;
  /** 原文：格式漂移时折起来给人看，也是唯一的真相来源。 */
  raw: string;
}

/** `Sub-agent "fabric-x" completed.` 这类 runner 包装前缀，不属于报告本身。 */
const SUBAGENT_PREFIX = /^\s*Sub-agent\s+"[^"]*"(?:\s*\([^)]*\))?\s*(?:completed|failed)[.!:]?\s*/i;

function text(value: unknown, limit: number): string {
  return typeof value === "string" ? value.trim().slice(0, limit) : "";
}

/** 字符串数组字段的统一清洗：非数组、混入非字符串、超长都按格式漂移处理。 */
function stringList(value: unknown, limit: number, maxItem = 300): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim().slice(0, maxItem))
    .filter(Boolean)
    .slice(0, limit);
}

export function parseSubagentReport(summary: string): SubagentReportView {
  const raw = summary.trim();
  // 三段容错：剥包装前缀 → 单独取 Verification 落款 → 在剩下的正文里找 JSON 边界。
  const body = raw.replace(SUBAGENT_PREFIX, "").trim();
  const verification = body.match(/Verification:\s*(UNVERIFIED|verified)\b/i);
  const verified = verification ? !/UNVERIFIED/i.test(verification[1]) : null;
  const head = body.replace(/Verification:[\s\S]*$/i, "").trim();
  const start = head.indexOf("{");
  const end = head.lastIndexOf("}");
  let parsed: Record<string, unknown> | null = null;
  if (start >= 0 && end > start) {
    try {
      const candidate = JSON.parse(head.slice(start, end + 1)) as unknown;
      if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
        parsed = candidate as Record<string, unknown>;
      }
    } catch {
      parsed = null;
    }
  }
  if (!parsed) {
    return {
      verdict: null,
      conclusion: (head || raw).slice(0, 400),
      keyChanges: [],
      evidence: [],
      ruledOut: [],
      nextSteps: "",
      errorTrace: "",
      verified,
      raw,
    };
  }
  const status = text(parsed.status, 20);
  const verdict: SubagentReportVerdict | null =
    status === "success" || status === "failed" || status === "need_help"
      ? (status as SubagentReportVerdict)
      : null;
  return {
    verdict,
    conclusion: text(parsed.conclusion, 400),
    keyChanges: stringList(parsed.key_changes, 20),
    evidence: stringList(parsed.evidence, 8),
    ruledOut: stringList(parsed.ruled_out, 6),
    nextSteps: text(parsed.next_steps, 400),
    errorTrace: text(parsed.error_trace, 600),
    verified,
    raw,
  };
}

/**
 * 报告的缺口（软提示，不阻塞）。
 *
 * 为什么不做硬门禁：格式能伪造、证据不能，硬门禁只会逼模型编 locator 来过关。
 * 这里只陈述事实，重派由父按策略决定（≤1 次）。
 */
export function evidenceGapsOf(view: SubagentReportView): string[] {
  const gaps: string[] = [];
  if (view.verdict !== "success") return gaps;
  if (view.evidence.length === 0) gaps.push("no reproducible evidence (path:line or command output)");
  if (view.keyChanges.length === 0) gaps.push("no changed-file / finding list");
  return gaps;
}

/**
 * 回给主 Agent 的一行缺口提示。
 *
 * 必须挂在 `condenseReport` **之外**：父侧报告有 1200 字符预算，超了按行截断，
 * JSON 里的 `evidence` 会被吃掉 —— 外挂这一行才保证父一定看到「结论缺证据」。
 */
export function evidenceGapNotice(summary: string): string {
  const gaps = evidenceGapsOf(parseSubagentReport(summary));
  if (gaps.length === 0) return "";
  return (
    "Evidence gaps: " + gaps.join("; ") + ". " +
    "Treat the conclusion as unverified — re-dispatch once naming the missing evidence, or take over."
  );
}
