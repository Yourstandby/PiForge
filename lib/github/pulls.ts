/**
 * GitHub PR 的只读通道（面板用）：解析 remote → 拉一页 PR → 归一化成面板要吃的样子。
 *
 * 只读：不评论、不改状态。写回走的不是这里（agent-host/superagent/sources/github/channel.ts
 * 那条链路有授权台账，别绕过它）。
 *
 * 纯函数（`parseGitHubRemote` / `normalizePull`）单独导出，好直接跑测试；
 * 网络那层接受注入的 fetch，测试不用真连 GitHub。
 */
export interface GitHubRepoRef {
  owner: string;
  repo: string;
  /** `owner/repo`，GitHub API 里到处用它。 */
  fullName: string;
}

export type PullState = "open" | "draft" | "merged" | "closed";

export interface PullRow {
  number: number;
  title: string;
  state: PullState;
  author: string;
  /** `head ← base` 的 head 分支名。 */
  branch: string;
  updatedAt: string;
  url: string;
  comments: number;
}

/** `git@github.com:o/r.git`、`https://github.com/o/r`、`ssh://git@github.com/o/r.git` 都要认。 */
export function parseGitHubRemote(remote: string): GitHubRepoRef | null {
  const value = remote.trim();
  const ssh = /^(?:ssh:\/\/)?git@github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/u.exec(value);
  const https = /^https?:\/\/(?:[^@/]+@)?github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/u.exec(value);
  const match = ssh ?? https;
  if (!match) return null;
  const [, owner, repo] = match;
  if (!owner || !repo) return null;
  return { owner, repo, fullName: `${owner}/${repo}` };
}

/**
 * GitHub 的 `state` 只有 open/closed，PR 是不是合并过要看 `merged_at`，
 * 草稿看 `draft` —— 面板要的四态就这三样拼出来。
 */
function pullState(json: Record<string, unknown>): PullState {
  if (json.merged_at) return "merged";
  if (json.state === "closed") return "closed";
  return json.draft === true ? "draft" : "open";
}

export function normalizePull(json: Record<string, unknown>): PullRow | null {
  const number = json.number;
  const title = json.title;
  const htmlUrl = json.html_url;
  if (typeof number !== "number" || typeof title !== "string" || typeof htmlUrl !== "string") return null;
  const head = (json.head ?? {}) as { ref?: unknown };
  const user = (json.user ?? {}) as { login?: unknown };
  return {
    number,
    title,
    state: pullState(json),
    author: typeof user.login === "string" ? user.login : "",
    branch: typeof head.ref === "string" ? head.ref : "",
    updatedAt: typeof json.updated_at === "string" ? json.updated_at : "",
    url: htmlUrl,
    comments: typeof json.comments === "number" ? json.comments : 0,
  };
}

export interface FetchPullsResult {
  ok: boolean;
  pulls: PullRow[];
  /** 失败原因是给人看的：没 token、限流、找不到仓库… */
  reason?: string;
}

/** 拉一页 PR（默认按最近更新）。token 缺省时 GitHub 只给 60 次/小时。 */
export async function fetchPulls(
  repo: GitHubRepoRef,
  options: { token?: string; fetchImpl?: typeof fetch; limit?: number } = {},
): Promise<FetchPullsResult> {
  const doFetch = options.fetchImpl ?? fetch;
  const limit = options.limit ?? 20;
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    "user-agent": "PiForge",
  };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  try {
    const response = await doFetch(
      `https://api.github.com/repos/${repo.fullName}/pulls?state=all&sort=updated&direction=desc&per_page=${limit}`,
      { headers, cache: "no-store" },
    );
    if (!response.ok) {
      const remaining = response.headers.get("x-ratelimit-remaining");
      const limitted = response.status === 403 || response.status === 429;
      return {
        ok: false,
        pulls: [],
        reason: limitted && remaining === "0" ? "GitHub 限流（没配 token 时只有 60 次/小时）" : `GitHub 返回 ${response.status}`,
      };
    }
    const list = (await response.json()) as unknown;
    if (!Array.isArray(list)) return { ok: false, pulls: [], reason: "GitHub 返回的不是列表" };
    const pulls = list
      .map((item) => (item && typeof item === "object" ? normalizePull(item as Record<string, unknown>) : null))
      .filter((item): item is PullRow => item !== null);
    return { ok: true, pulls };
  } catch (error) {
    return { ok: false, pulls: [], reason: error instanceof Error ? error.message : "请求失败" };
  }
}
