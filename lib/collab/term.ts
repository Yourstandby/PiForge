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
