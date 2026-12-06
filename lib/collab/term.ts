/**
 * 工具输出的终端行分类：设计稿的 .term 用 data-k 上色。
 *
 * 输入是工具结果的原文（被截断过），这里只做**极轻**的判定：一行是以 ✓/passed 开头
 * 还是以 ✗/failed 开头，其余一律 dim。不解析测试框架，也不假装知道退出码。
 */
export type TermLineKind = "ok" | "bad" | "dim";

const OK = /^(✓|✔|√|ok\b|pass(ed)?\b)/i;
const BAD = /^(✗|✘|×|x\s|fail(ed)?\b|error\b)/i;

export function classifyTermLine(line: string): TermLineKind {
  const text = line.trim();
  if (!text) return "dim";
  if (BAD.test(text)) return "bad";
  if (OK.test(text)) return "ok";
  if (/\b\d+\s+passed\b/i.test(text)) return "ok";
  if (/\b\d+\s+failed\b/i.test(text)) return "bad";
  return "dim";
}

/**
 * 终端块右上角的状态徽标：设计稿这里是「一行摘要」而不是「失败/通过」两个字
 * —— `2 failed · 5121ms` / `4 tokens · 0 drift` 比一个形容词信息量大。
 *
 * 只认输出里已经写着的数字（测试框架自己会打），不猜、不补。取不到就退回语气词。
 */
export function termSummary(output: string, tone: "ok" | "fail" | "running" | "info"): string {
  const failed = lastNumber(output, /(\d+)\s+failed\b/gi);
  const passed = lastNumber(output, /(\d+)\s+pass(?:ed)?\b/gi);
  const ms = lastNumber(output, /(\d+(?:\.\d+)?)\s*ms\b/gi);
  const parts: string[] = [];
  if (failed !== null && failed > 0) parts.push(failed + " failed");
  else if (passed !== null && passed > 0) parts.push(passed + " passed");
  if (ms !== null) parts.push(Math.round(ms) + "ms");
  if (parts.length > 0) return parts.join(" · ");
  return tone === "fail" ? "失败" : tone === "running" ? "运行中" : tone === "ok" ? "通过" : "·";
}

/** 同一指标在输出里出现多次时取最后一次（测试框架的汇总行在末尾）。 */
function lastNumber(output: string, pattern: RegExp): number | null {
  let hit: RegExpExecArray | null;
  let value: number | null = null;
  while ((hit = pattern.exec(output)) !== null) value = Number(hit[1]);
  return value;
}

/** 终端块只展示有界行数：工具结果可能是几万行，面板不是日志查看器。 */
export function termLines(output: string, maxLines = 16, maxChars = 220): { text: string; kind: TermLineKind }[] {
  return output
    .split("\n")
    .slice(0, maxLines)
    .map((line) => {
      const text = line.length > maxChars ? line.slice(0, maxChars) + "…" : line;
      return { text, kind: classifyTermLine(text) };
    });
}
