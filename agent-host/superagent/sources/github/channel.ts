/**
 * GitHub 回写：一条评论，仅此而已。
 *
 * 会话没了（404/410/锁定）→ gone：由 Outbox 记 dropped，不再重试。
 * 其他失败（5xx、超时）→ 抛错：交给 effect 退避重试，因为那多半是暂时的。
 */
import type { ChannelRef, OutboundMessage } from "../../../../packages/superagent-core/src/core/index.ts";
import type { FetchLike } from "./poll.ts";
import type { SendResult } from "../../outbox.ts";

export interface GitHubChannelOptions {
  fetch?: FetchLike;
  token?: string;
  baseUrl?: string;
  userAgent?: string;
}

/**
 * 造一个发送函数。地址约定（由 read.ts 写入 ChannelRef.address）：
 * `{ kind: 'issue' | 'pull_request', repo, number }` —— Issue 与 PR 的评论端点相同。
 */
export function createGitHubChannel(options: GitHubChannelOptions = {}): (message: OutboundMessage) => Promise<SendResult> {
  const base = (options.baseUrl ?? "https://api.github.com").replace(/\/$/, "");
  const fetchImpl = options.fetch ?? (globalThis.fetch as unknown as FetchLike);

  return async (message: OutboundMessage): Promise<SendResult> => {
    const address = message.channel.address;
    const repo = address.repo ?? "";
    const number = address.number ?? "";
    if (!repo || !number) return "gone";
    const response = await fetchImpl(`${base}/repos/${repo}/issues/${number}/comments`, {
      method: "POST",
      headers: {
        accept: "application/vnd.github+json",
        "content-type": "application/json",
        "user-agent": options.userAgent ?? "piforge-superagent",
        ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      },
      body: JSON.stringify({ body: message.text }),
    });
    if (response.status === 404 || response.status === 410 || response.status === 403) return "gone";
    if (response.status < 200 || response.status >= 300) throw new Error(`GitHub 回写失败 ${response.status}`);
    return "sent";
  };
}

/** 消息该发到哪个会话：Issue/PR 号来自 ChannelRef，缺了就是发不出去（由 Channel 判 gone）。 */
export function channelAddressOf(channel: ChannelRef): { repo?: string; number?: string; kind?: string } {
  return { repo: channel.address.repo, number: channel.address.number, kind: channel.address.kind };
}
