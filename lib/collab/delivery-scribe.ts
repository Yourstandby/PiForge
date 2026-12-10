/**
 * 「这一轮到底交了什么」的纯判定层（不碰进程、不碰盘）。
 *
 * 为什么需要它：gate 的 deliver 条件只数黑板上的 artifact / 带 commit·verify 锚点的记录，
 * 而模型常常只把改动 commit 进 git、没写板 —— 于是活干完了，gate 还红着，人只能自己去点
 * 「放行」。让人记住「记得写 artifact」是记忆型规则，一定会漏；正确做法是把 git 这个
 * 不可否认的事实接进来，让"交付"由结构判定，而不是由谁记得写。
 *
 * 职责边界：
 *   - 本文件只做**纯函数**判定（输入 git 取来的 sha/文件与黑板已有记录，输出要不要落板）；
 *   - git 取数在 agent-host/git-delivery.ts，写板在 agent-host/delivery-scribe.ts。
 */

/** 轮次归属的提交 trailer：写进 commit message，让「这笔提交属于哪个会话」可机械回答。 */
export const SESSION_TRAILER = "PiForge-Session";

/** 写板时用的判重锚点：`scribe:<sha 列表>`。重放/重连不会把同一次交付写两遍。 */
export const SCRIBE_REF_PREFIX = "scribe:";

export interface CommitFact {
  sha: string;
  /** commit message 全文（trailer 从里面认）。 */
  message: string;
  at: number;
}

/** 解析 commit message 里的 trailer：`PiForge-Session: <id>`，大小写与多余空格都容忍。 */
export function sessionOf(commit: Pick<CommitFact, "message">): string | null {
  const re = new RegExp("^\\s*" + SESSION_TRAILER + "\\s*:\\s*(\\S+)\\s*$", "im");
  const hit = re.exec(commit.message);
  return hit ? (hit[1] ?? null) : null;
}

/**
 * 挑出属于这个会话的提交。
 *
 * 归属判据按**可靠性**从强到弱：
 *   1. trailer 写了本会话 id —— 最硬；
 *   2. 没写 trailer、但落在时间窗内 —— 兼容旧提交；
 *   3. trailer 明确写了别的会话 —— 排除（同仓多会话时这条最救命）。
 * 宁可少认一笔，也不能把别人的活算成自己的交付。
 */
export function commitsOfSession(input: {
  sessionId: string;
  commits: readonly CommitFact[];
  since: number;
  now: number;
}): string[] {
  const out: string[] = [];
  for (const commit of input.commits) {
    const owner = sessionOf(commit);
    if (owner) {
      if (owner === input.sessionId) out.push(commit.sha);
      continue;
    }
    if (commit.at >= input.since && commit.at <= input.now) out.push(commit.sha);
  }
  return [...new Set(out)];
}

type RefEntry = { kind: string; refs?: readonly string[] | undefined };

/** 黑板上已有的交付证据（artifact，或带 commit:/verify: 锚点的记录）覆盖了哪些 sha。 */
export function scribedCommits(entries: readonly RefEntry[]): Set<string> {
  const covered = new Set<string>();
  for (const entry of entries) {
    const refs = entry.refs ?? [];
    /* 交付判定要和 lib/collab/evidence.ts 同口径：artifact、或带 commit / verify 锚点。
       只有交付记录里的 sha 才算数，否则任意一条 note 抄个 sha 就"已交付"了。 */
    const delivery =
      entry.kind === "artifact" ||
      refs.some((ref) => /^commit:[0-9a-f]{7,40}$/i.test(ref.trim())) ||
      refs.some((ref) => /^verify:\d+:/.test(ref.trim()));
    if (!delivery) continue;
    for (const ref of refs) {
      const hit = /^commit:([0-9a-f]{7,40})$/i.exec(ref.trim());
      if (hit) covered.add((hit[1] ?? "").toLowerCase());
    }
  }
  return covered;
}

/** 两个锚点里的 sha 是否指同一笔提交（短 sha 与全 sha 要能对上）。 */
function sameCommit(a: string, b: string): boolean {
  const left = a.toLowerCase();
  const right = b.toLowerCase();
  return left === right || left.startsWith(right) || right.startsWith(left);
}

export interface ScribePlan {
  /** 待落板的 sha（已在板上的不算）。 */
  pending: string[];
  /** 判重锚点：排序后拼起来，同一批提交永远得到同一个字符串。 */
  ref: string;
}

/**
 * 决定这一轮要不要补一条 artifact。
 *
 * 三个"不写"的情形，每一条都对应一个真实的重复来源：
 *   - 没有提交：没东西可报，空 artifact 只会污染交付统计；
 *   - 全部已在板上：重放、重连、模型自己已经写过的那条；
 *   - 本轮已经写过同一笔：Host 再补一条就是同一个交付两份记录，交付条数虚高。
 */
export function planScribe(input: {
  sessionId: string;
  commits: readonly CommitFact[];
  entries: readonly RefEntry[];
  since: number;
  now: number;
}): ScribePlan | null {
  const mine = commitsOfSession(input);
  if (mine.length === 0) return null;
  const covered = scribedCommits(input.entries);
  const pending = mine.filter((sha) => ![...covered].some((known) => sameCommit(sha, known)));
  if (pending.length === 0) return null;
  const ref = SCRIBE_REF_PREFIX + [...pending].sort().join(",");
  if (input.entries.some((entry) => (entry.refs ?? []).includes(ref))) return null;
  return { pending, ref };
}
