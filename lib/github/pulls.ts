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

/** 四态的明暗两档色（面板与悬浮卡共用，别各写一份）。 */
export const PULL_STATE_COLORS: Record<PullState, readonly [light: string, dark: string]> = {
  open: ["#199f43", "#5ecc71"],
  draft: ["#84848a", "#adadb1"],
  merged: ["#a631be", "#d568ea"],
  closed: ["#d52c36", "#ff6762"],
};

/** 直接可用的 CSS 颜色，跟着 <html> 的 color-scheme 换档。 */
export function pullStateColor(state: PullState): string {
  const [light, dark] = PULL_STATE_COLORS[state];
  return `light-dark(${light}, ${dark})`;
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

/**
 * API 基址：默认 api.github.com，可用 `PIFORGE_GITHUB_API`（或通用的 `GITHUB_API_URL`）
 * 指向自建/企业版反代 —— 这台机器直连 GitHub 是断的，没有可换的基址就只能等网络。
 */
export function githubApiBase(): string {
  const base = process.env.PIFORGE_GITHUB_API ?? process.env.GITHUB_API_URL;
  return (base && base.trim().length > 0 ? base : "https://api.github.com").replace(/\/$/u, "");
}

/**
 * 代理：Node 的 fetch 默认不读 HTTP(S)_PROXY，要显式给 dispatcher。
 * （t3 的做法是用 undici 的 EnvHttpProxyAgent 统一铺一层；这里只做够用的那份。）
 */
async function proxyDispatcher(): Promise<{ dispatcher?: unknown }> {
  const proxy =
    process.env.HTTPS_PROXY ?? process.env.https_proxy ?? process.env.HTTP_PROXY ?? process.env.http_proxy;
  if (!proxy) return {};
  try {
    const undici = await import("undici");
    return { dispatcher: new undici.ProxyAgent(proxy) };
  } catch {
    return {};
  }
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
  options: { token?: string; fetchImpl?: typeof fetch; limit?: number; branch?: string } = {},
): Promise<FetchPullsResult> {
  const doFetch = options.fetchImpl ?? fetch;
  const limit = options.limit ?? 20;
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    "user-agent": "PiForge",
  };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  // branch：只捞这条分支的 PR（GitHub 要求 owner:branch，冒号不能编码、分支里的 / 保留原样），
  // 不然 head 过滤查不到东西。用来在仓库卡上显示"当前分支的 PR"。
  const head = options.branch
    ? `&head=${encodeURIComponent(repo.owner)}:${encodeURI(options.branch)}`
    : "";
  const path = `/repos/${repo.fullName}/pulls?state=all&sort=updated&direction=desc&per_page=${limit}${head}`;
  const primary = githubApiBase();
  // 直连 api.github.com 不通时（国内网络）退到公共镜像；只有没带 token 才敢走第三方，
  // 有 token 时必须显式设 PIFORGE_GITHUB_API 自己指定可信镜像，不能偷偷把凭据发出去。
  const bases = [primary];
  if (!options.token && primary === "https://api.github.com") {
    bases.push("https://gh-proxy.com/https://api.github.com");
  }
  let lastError: unknown = null;
  try {
    let response: Response | null = null;
    for (const base of bases) {
      try {
        response = await doFetch(`${base}${path}`, {
          headers,
          cache: "no-store",
          ...(await proxyDispatcher()),
        } as RequestInit);
        break;
      } catch (error) {
        lastError = error;
      }
    }
    if (!response) {
      const message = lastError instanceof Error ? lastError.message : "请求失败";
      return {
        ok: false,
        pulls: [],
        reason: `GitHub 请求没通（${message}）；可设 PIFORGE_GITHUB_API 走镜像`,
      };
    }
    if (!response.ok) {
      const remaining = response.headers.get("x-ratelimit-remaining");
      const limitted = response.status === 403 || response.status === 429;
      return {
        ok: false,
        pulls: [],
        reason:
          limitted && remaining === "0"
            ? "GitHub 限流（没配 token 时只有 60 次/小时）"
            : response.status === 401
              ? "GITHUB_TOKEN 无效或已过期"
              : response.status === 403
                ? "GitHub 返回 403（token 权限不足或限流）"
                : response.status === 404
                  ? "GitHub 返回 404（仓库不存在或 token 无权限）"
                  : `GitHub 返回 ${response.status}`,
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
