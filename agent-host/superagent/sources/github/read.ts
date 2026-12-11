/**
 * GitHub → Trigger 的映射（纯函数，唯一有判断的地方）。
 *
 * 纪律（docs/002）：
 *   - `human` 由 Source 声明，不是猜的：Bot 账号、`*[bot]` 一律 false；
 *   - `addressed` 只认 @ 了 agent 账号：这是"明确请求"的唯一入口；
 *   - `text` 与 `meta` 都是不可信外部数据，core 不解释 meta；
 *   - Trigger id 稳定且唯一：同一条评论被轮询两遍只会产生一个 Trigger。
 */
import type { Trigger } from "../../../../packages/superagent-core/src/core/index.ts";

/** 我们关心的几类 GitHub 事件，字段就是上游 API 的最小可用子集。 */
export type GitHubEvent =
  | {
      kind: "issue";
      repo: string;
      number: number;
      title: string;
      body?: string;
      user: { login: string; type?: string };
      at: string;
      url?: string;
      labels?: string[];
    }
  | {
      kind: "issue_comment";
      repo: string;
      number: number;
      commentId: string;
      body?: string;
      user: { login: string; type?: string };
      at: string;
      url?: string;
      pullRequest?: boolean;
    }
  | {
      kind: "pull_request";
      repo: string;
      number: number;
      title: string;
      body?: string;
      user: { login: string; type?: string };
      at: string;
      url?: string;
      head?: string;
    };

/** 正文进 Trigger 的上限：Trigger 是审计记录，不是全文仓库。 */
export const TEXT_LIMIT = 4_000;

export function isBot(user: { login: string; type?: string }): boolean {
  return user.type === "Bot" || /\[bot\]$/i.test(user.login);
}

/** 正文里是否 @ 了 agent 的任一账号；`@` 前不能是单词字符，避免 `foo@bar` 误判。 */
export function addressedTo(body: string | undefined, agentLogins: readonly string[]): "mention" | undefined {
  if (!body) return undefined;
  for (const login of agentLogins) {
    const escaped = login.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`(^|[^\\w.+-])@${escaped}(?![\\w-])`, "i").test(body)) return "mention";
  }
  return undefined;
}

/** Thread 身份：一个 Issue/PR 一条线，评论落在线里。 */
export function threadOf(repo: string, number: number): string {
  return `${repo}#${number}`;
}

export interface MapOptions {
  /** agent 在这个 Source 上的账号：@ 它们才算"明确请求"。 */
  agentLogins: readonly string[];
}

export function toTrigger(event: GitHubEvent, options: MapOptions): Trigger {
  const thread = threadOf(event.repo, event.number);
  const threadRef = { source: "github", id: thread };
  const body = "body" in event ? event.body : undefined;
  const addressed = addressedTo(body, options.agentLogins);
  const channel = {
    source: "github",
    thread,
    address: {
      kind: event.kind === "pull_request" || (event.kind === "issue_comment" && event.pullRequest) ? "pull_request" : "issue",
      repo: event.repo,
      number: String(event.number),
    },
  };
  const id =
    event.kind === "issue"
      ? `github:${event.repo}:issue:${event.number}:${event.at}`
      : event.kind === "pull_request"
        ? `github:${event.repo}:pull:${event.number}:${event.at}`
        : `github:${event.repo}:comment:${event.commentId}`;
  return {
    id,
    source: "github",
    threads: [threadRef],
    actor: { source: "github", id: event.user.login },
    human: !isBot(event.user),
    ...(addressed ? { addressed } : {}),
    at: event.at,
    text: clip(event.kind === "issue_comment" ? (body ?? "") : [event.title, body ?? ""].join("\n\n")),
    channel,
    ...(event.url ? { url: event.url } : {}),
    meta: {
      repo: event.repo,
      number: event.number,
      kind: event.kind,
      ...(event.kind === "pull_request" && event.head ? { head: event.head } : {}),
      ...(event.kind === "issue" && event.labels?.length ? { labels: event.labels } : {}),
    },
  };
}

function clip(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > TEXT_LIMIT ? `${trimmed.slice(0, TEXT_LIMIT)}…` : trimmed;
}
