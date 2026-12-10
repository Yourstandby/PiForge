/**
 * 进行中的半截正文：怎么渲染，以及在哪一层只画一次。
 *
 * 两个症状都长在这条链路上，判据放在一处，别再让组件各记一套：
 *
 * ① **同一段话画两遍。** buildView 把 `parentActivity.streaming` 变成流水里的一条
 *    （`stream:<id>`，带 streaming 标记），右栏末尾又有一个「进行中气泡」按 streaming
 *    属性再画一份 —— 两条正文逐字相同，人看到的是同一段话上下各一条，中间还夹着光标。
 *    气泡是唯一该留的那一份（它带当前动作与光标），流水里那条摘掉。
 *
 * ② **半截正文渲染成一坨非结构文字。** 模型正写到 `**`、反引号、围栏的一半时，
 *    markdown 把它们当普通字符：界面上是一串裸星号、裸反引号，等落定才忽然变成
 *    加粗与代码块。结构要一开始就在，能做的只有把「还没闭合的标记」补齐。
 */

/** 围栏行（``` 或 ~~~），缩进不超过 3 格 —— 与 markdown 的块级判定一致。 */
const FENCE_LINE = /^\s{0,3}(```+|~~~+)/;

/**
 * 末尾未闭合的围栏补一段收尾。
 *
 * 半截正文停在代码块中间是常态（改写代码的那几轮尤其多）：不补收尾，后面所有文字
 * 都被当成代码块排成等宽 —— 那不是「还没写完」，那是排版坏了。
 */
function closeFence(text: string): string {
  let open: string | null = null;
  for (const line of text.split("\n")) {
    const match = FENCE_LINE.exec(line);
    if (!match) continue;
    open = open ? null : match[1]!;
  }
  return open ? text + "\n" + open : text;
}

/**
 * 行内标记：只补成对的、且在最后一行上还没写完的那一半。
 *
 * 只认 `**` / `~~` / 反引号三种。单个 `*` 与 `_` 在正文里可能只是个符号（乘号、
 * 变量名、路径片段），补错了会把下半段整段渲染成斜体 —— 宁可少补，不可错补。
 */
const INLINE_MARKS = ["**", "~~", "`"] as const;

function closeInline(line: string): string {
  let masked = line;
  const closers: string[] = [];
  for (const mark of INLINE_MARKS) {
    if ((masked.split(mark).length - 1) % 2 === 1) {
      closers.push(mark);
      masked += mark;
    }
    /* 已配对的部分换成占位符：`**` 里的星号不能再被后面的判定数一遍。占位符只用于
       计数，永远不会进入返回值。 */
    masked = masked.split(mark).join("\u0000".repeat(mark.length));
  }
  return closers.length > 0 ? line + closers.join("") : line;
}

/** 只补最后一行：上一行已经写完（有换行就说明这一行结束了）。 */
function closeInlineTail(text: string): string {
  const breakAt = text.lastIndexOf("\n");
  const tail = text.slice(breakAt + 1);
  /* 围栏行本身是三个反引号：按行内标记去补会变成四个，把代码块收尾写成正文。 */
  if (FENCE_LINE.test(tail)) return text;
  return text.slice(0, breakAt + 1) + closeInline(tail);
}

/** 交给 markdown 之前跑一次：半截正文也要有结构，落定时不跳。 */
export function stabilizeStreaming(text: string): string {
  if (!text) return text;
  return closeInlineTail(closeFence(text));
}

/** 流水里的一条：判「谁还在说」只需要这三个字段。 */
export type LiveRow = { streaming?: boolean; role: string; text: string };

/**
 * 把「主 Agent 正在进行中」的那一条从流水里摘出来。
 *
 * 只摘 `role === "parent"`：进行中气泡只服务主 Agent，子 Agent 的半截正文就在流水里
 * 就地显示，摘掉它们会凭空少一条。返回的 live 让调用方知道气泡有没有第二份正文可兜底
 * （属性被上层按「在跑」判掉时，流水里那条仍然是真相）。
 */
export function splitLiveRows<T extends LiveRow>(rows: readonly T[]): { rows: T[]; live: T | null } {
  let live: T | null = null;
  for (const row of rows) if (row.streaming && row.role === "parent") live = row;
  if (!live) return { rows: [...rows], live: null };
  return { rows: rows.filter((row) => row !== live), live };
}
