/**
 * 派发指令里那两句「要求」。
 *
 * 为什么单独成一个文件：同一段文案有**两个**消费者 —— 一边塞进 prompt（lib/collab/dispatch.ts），
 * 一边用来判定「这条 user 记录是 Host 的机器指令，不是任务」（agent-host/board-task.ts 的
 * DISPATCH_WRAPPER_HINTS）。以前两边各写一份，改措辞时镜像去重就静默失效：任务流里长出
 * 「【协作黑板】人问了…」这种假任务，而且没人会把它和文案改动联系起来。
 *
 * 所以这里只放**字面量**，判定用的正则也从字面量拼出来（见 dispatchHintMatcher）。
 */

export type DispatchIntent = "act" | "ask";

/** 允许动手：改代码、派子 Agent、提交，都在这条指令的授权范围内。 */
export const DISPATCH_HINT_ACT =
  "要求：先结论（≤3 句）；人要的是落地，允许改代码、允许 spawn_agent——直接动手，答完写清改了什么、提交在哪（不必再回帖，Host 会镜像进黑板）。";

/** 只作答：冻结的只是手脚，不是篇幅；人明确要「只答一句」时才用它。 */
export const DISPATCH_HINT_ASK =
  "要求：先结论（≤3 句），有必要再用 board read 取上下文。答完不必再回帖——Host 会把本轮结论镜像进黑板。不要拆解任务、不要 spawn_agent。";

/**
 * 判定「这段文本是不是 Host 的派发包装」的正则。
 *
 * 从上面两句字面量里摘出稳定的特征片段，而不是另抄一份 —— 抄一份就意味着
 * 文案一改就得记得改两处（boards-task 里那条 `不要s*spawn_agent` 正是这么写歪的：
 * 少了一个反斜杠，靠「不要拆解任务」碰巧命中，改文案那天就会漏）。
 */
export const DISPATCH_HINT_MARKERS: readonly string[] = [
  "不要拆解任务",
  "不要 spawn_agent",
  "允许 spawn_agent",
  "答完不必再回帖",
  "Host 会镜像进黑板",
  "先结论",
];

/** 给 board-task 用的匹配器：任何一条特征出现都足够判定这是机器指令。 */
export function isDispatchWrapper(text: string): boolean {
  return DISPATCH_HINT_MARKERS.some((marker) => text.includes(marker));
}
