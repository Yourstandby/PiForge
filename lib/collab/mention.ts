/**
 * `@` 提及的纯逻辑：从哪里触发、候选怎么排、键盘怎么走。
 *
 * 单独放这里而不是留在 .tsx 里：这些是纯函数，`node --test` 能直接跑；
 * 组件里那层只负责把光标位置、点击事件接上。判断错一次的具体后果是
 * `a@b.com` 弹出候选，或者打了空格浮层还赖着不走 —— 值得单独钉住。
 */

/** 一条被选中的提及：id 是事实，name 只用于显示。 */
export interface AgentMention {
  id: string;
  name: string;
}

/** 触发补全的那段 `@xxx`：从哪个位置开始、已经输入了什么。 */
export interface MentionQuery {
  /** `@` 在文本里的下标。 */
  start: number;
  /** `@` 之后已经输入的字符（用于过滤）。 */
  query: string;
}

/** 往回看多少字符找 `@`。太长会让长文本里每个 `@` 都触发。 */
const LOOKBACK = 24;

/**
 * 从光标位置往前找触发中的 `@`。
 *
 * 三条约束都是为了不误触发：
 *   1. `@` 必须在行首或空白之后（邮箱 a@b.com 不算）；
 *   2. `@` 与光标之间不能有空格（打了空格就不算还在选人）；
 *   3. 最多回看 24 个字符。
 */
export function mentionQueryAt(text: string, caret: number): MentionQuery | null {
  if (caret <= 0) return null;
  const from = Math.max(0, caret - LOOKBACK);
  const window = text.slice(from, caret);
  const at = window.lastIndexOf("@");
  if (at < 0) return null;
  const before = at === 0 ? "" : window[at - 1];
  if (before && !/\s/.test(before)) return null;
  const query = window.slice(at + 1);
  if (/\s/.test(query)) return null;
  return { start: from + at, query };
}

/** 只有组件需要的字段（避免 lib 层反向依赖 UI 类型）。 */
export interface MentionCandidate {
  id: string;
  name: string;
  archived?: boolean;
}

/**
 * 按 id / 名字过滤候选。
 *
 * 排序：在跑的在前、归档的在后，同档按名字。人多数时候是要找"现在能干活的
 * 那个人"，归档的留在列表里是为了能说"你上次做的那个接着改"。
 */
export function filterMentionCandidates<T extends MentionCandidate>(
  agents: readonly T[],
  query: string,
): T[] {
  const needle = query.trim().toLowerCase();
  const matched = needle
    ? agents.filter(
        (agent) =>
          agent.name.toLowerCase().includes(needle) || agent.id.toLowerCase().includes(needle),
      )
    : [...agents];
  return matched.sort((left, right) => {
    const rank = (agent: T) => (agent.archived ? 1 : 0);
    return rank(left) - rank(right) || left.name.localeCompare(right.name);
  });
}

/** 键盘导航：返回下一个高亮下标（循环）。 */
export function moveMentionCursor(current: number, delta: number, length: number): number {
  if (length <= 0) return 0;
  return (current + delta + length) % length;
}
