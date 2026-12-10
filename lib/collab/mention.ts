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
export interface MentionFilterOptions {
  /**
   * 是否把「已结束（归档）」的候选手列出来。
   *
   * 默认不列：提及的语义是「把这条交给谁」，而归档的 Agent（临时子 Agent、
   * 已收工的席位）接不了活 —— 列出来只会让人点一个不回话的人。
   * 真要指名它（「你上次做的那个接着改」）时，把名字打进去再给一次同类检索即可，
   * 那时是人的明确意图，不是列表在替他推荐。
   */
  includeArchived?: boolean;
}

export function filterMentionCandidates<T extends MentionCandidate>(
  agents: readonly T[],
  query: string,
  options: MentionFilterOptions = {},
): T[] {
  const needle = query.trim().toLowerCase();
  const pool = options.includeArchived ? agents : agents.filter((agent) => !agent.archived);
  const matched = needle
    ? pool.filter(
        (agent) =>
          agent.name.toLowerCase().includes(needle) || agent.id.toLowerCase().includes(needle),
      )
    : [...pool];
  return matched.sort((left, right) => {
    const rank = (agent: T) => (agent.archived ? 1 : 0);
    return rank(left) - rank(right) || left.name.localeCompare(right.name);
  });
  /* 注意：这里**不**按名字去重。去重该在"谁占了这个名字"的层面做（见 buildView 的
     席位接管），否则会把两个不同 id 的真人合并成一个，@ 过去只能发给其中一个。 */
}

/**
 * 候选列表的最后一层去重：同一个名字只留一条，先来的留下。
 *
 * 为什么还要这一层：席位接管修好之后理论上不会重名，但黑板/舰队/子 Agent 三条
 * 来源都可能给出同名（两个会话里各有一位 UI）。人看到两行一模一样的人只会困惑，
 * 而且选哪个都像是随机的 —— 所以列表层面兜底，并把名字相同的条数标出来。
 */
export function dedupeMentionCandidates<T extends MentionCandidate>(rows: readonly T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const row of rows) {
    const key = row.name.trim().toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(row);
  }
  return out;
}

/**
 * 提交前把 `@名字` 已经被删掉的提及剔掉。
 *
 * 人把正文里的 `@小王` 删了，界面上看不出还挂着一条收件人；如果照发，
 * 板上的 refs 里就会出现一条「谁都没提到的指派」——事实与人以为的不一致，
 * 而且没人能从这个界面里发现。所以以正文为唯一真相：名字还在，提及才在。
 */
export function aliveMentions(
  text: string,
  mentions: readonly AgentMention[],
): AgentMention[] {
  return mentions.filter((mention) => text.includes("@" + mention.name));
}

/** 键盘导航：返回下一个高亮下标（循环）。 */
export function moveMentionCursor(current: number, delta: number, length: number): number {
  if (length <= 0) return 0;
  return (current + delta + length) % length;
}
