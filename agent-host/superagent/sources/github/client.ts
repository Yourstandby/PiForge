/**
 * GitHub 真客户端：只读。
 *
 * 为什么不是直接读 notifications：通知里**没有作者**（`subject` 只有标题和 URL），
 * 而授权第一件事就是"谁说的"。所以每条通知都要再取一次正文：
 *   - 有 `latest_comment_url` → 取评论（人、正文、时间、html_url）；
 *   - 否则取 Issue/PR 本身。
 * 取不到的条目跳过并计数，绝不让一条坏数据卡住整页（docs/003「Source failure」）。
 *
 * 条件请求用 ETag 当读位置：304 直接返回空页，读位置原样保留。
 */
import type { FetchLike, GitHubClient } from "./poll.ts";
import type { GitHubEvent } from "./read.ts";

export const GITHUB_API = "https://api.github.com";

export interface GitHubClientOptions {
  repo: string;
  token?: string;
  fetch?: FetchLike;
  baseUrl?: string;
  perPage?: number;
  userAgent?: string;
}

interface Json { [key: string]: unknown }

export function createGitHubClient(options: GitHubClientOptions): GitHubClient {
  const base = (options.baseUrl ?? GITHUB_API).replace(/\/$/, "");
  const fetchImpl = options.fetch ?? (globalThis.fetch as unknown as FetchLike);
  const perPage = options.perPage ?? 50;

  const headers = (extra: Record<string, string> = {}): Record<string, string> => ({
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    "user-agent": options.userAgent ?? "piforge-superagent",
    ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
    ...extra,
  });

  async function get(url: string, etag?: string): Promise<{ status: number; etag?: string; body?: Json }> {
    const response = await fetchImpl(url, { headers: headers(etag ? { "if-none-match": etag } : {}) });
    if (response.status === 304) return { status: 304, etag };
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`GitHub ${response.status} ${url}`);
    }
    return { status: response.status, etag: response.headers?.get?.("etag") ?? undefined, body: (await response.json()) as Json };
  }

  return {
    async list(cursor) {
      const page = await get(`${base}/repos/${options.repo}/notifications?all=true&per_page=${perPage}`, cursor);
      if (page.status === 304 || !page.body) return { items: [], cursor: cursor ?? "etag:none" };
      const notifications = Array.isArray(page.body) ? (page.body as Json[]) : [];
      const items: GitHubEvent[] = [];
      let skipped = 0;
      for (const notification of notifications) {
        try {
          const event = await toEvent(notification);
          if (event) items.push(event);
          else skipped += 1;
        } catch {
          skipped += 1;
        }
      }
      return { items, cursor: page.etag ?? cursor ?? "etag:none", skipped };
    },
  };

  /** 一条通知 → 一个事件；取不到正文就返回 undefined（由调用方计 skipped）。 */
  async function toEvent(notification: Json): Promise<GitHubEvent | undefined> {
    const subject = (notification.subject ?? {}) as Json;
    const type = String(subject.type ?? "");
    const latest = subject.latest_comment_url ? String(subject.latest_comment_url) : undefined;
    const subjectUrl = subject.url ? String(subject.url) : undefined;

    if (latest) {
      const response = await get(latest);
      const comment = response.body ?? {};
      const number = numberOf(subjectUrl);
      if (!number) return undefined;
      return {
        kind: "issue_comment",
        repo: options.repo,
        number,
        commentId: String(comment.id ?? ""),
        body: String(comment.body ?? ""),
        user: actorOf(comment.user),
        at: String(comment.created_at ?? notification.updated_at ?? new Date(0).toISOString()),
        ...(comment.html_url ? { url: String(comment.html_url) } : {}),
        ...(type === "PullRequest" ? { pullRequest: true } : {}),
      };
    }

    if (!subjectUrl) return undefined;
    const response = await get(subjectUrl);
    const body = response.body ?? {};
    const number = Number(body.number ?? numberOf(subjectUrl));
    if (!number) return undefined;
    const common = {
      repo: options.repo,
      number,
      title: String(body.title ?? subject.title ?? ""),
      body: String(body.body ?? ""),
      user: actorOf(body.user),
      at: String(body.created_at ?? notification.updated_at ?? new Date(0).toISOString()),
      ...(body.html_url ? { url: String(body.html_url) } : {}),
    };
    if (type === "PullRequest") {
      const head = (body.head as Json | undefined)?.ref;
      return { kind: "pull_request", ...common, ...(head ? { head: String(head) } : {}) };
    }
    if (type === "Issue") {
      const labels = Array.isArray(body.labels)
        ? (body.labels as Json[]).map((label) => String((label as Json).name ?? "")).filter(Boolean)
        : undefined;
      return { kind: "issue", ...common, ...(labels?.length ? { labels } : {}) };
    }
    return undefined;
  }
}

function actorOf(user: unknown): { login: string; type?: string } {
  const value = (user ?? {}) as Json;
  return { login: String(value.login ?? "unknown"), ...(value.type ? { type: String(value.type) } : {}) };
}

/** `.../issues/7` → 7；解析不出来就是"这条通知不能用"。 */
function numberOf(url: string | undefined): number | undefined {
  if (!url) return undefined;
  const match = /\/(issues|pulls|comments)\/(\d+)$/.exec(url.split("?")[0] ?? "");
  const value = Number(match?.[2] ?? url.split("/").pop());
  return Number.isInteger(value) && value > 0 ? value : undefined;
}
