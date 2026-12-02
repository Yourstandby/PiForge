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
    keyChanges: Array.isArray(parsed.key_changes)
      ? parsed.key_changes
          .filter((item): item is string => typeof item === "string")
          .map((item) => item.trim())
          .filter(Boolean)
          .slice(0, 20)
      : [],
    nextSteps: text(parsed.next_steps, 400),
    errorTrace: text(parsed.error_trace, 600),
    verified,
    raw,
  };
}
