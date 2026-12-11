/**
 * GitHubSource：把 GitHub 拉成 Trigger 流，只做三件事：读、去重、记读位置。
 *
 * 只读。回写（评论/PR）留到 Channel 那一刀，因为回写要过 Outbox 的幂等与保序，
 * 先读后写，出问题也只是一条错记录，不是一条发出去的话。
 *
 * 读位置（cursor）必须是持久的：重启后不能重放。它存在 store 的 kv 里。
 */
import type { Trigger } from "../../../../packages/superagent-core/src/core/index.ts";
import type { GitHubEvent } from "./read.ts";
import { toTrigger } from "./read.ts";

/** 读位置存储；生产是 store.kv，测试是内存。 */
export interface Cursors {
  get(key: string): string | undefined;
  set(key: string, value: string): void;
}

/** 只用到 fetch 的这一小块：URL + headers 进，状态码 + JSON 出。测试注入假的即可。 */
export interface FetchLike {
  (url: string, init?: { method?: string; body?: string; headers?: Record<string, string>; signal?: AbortSignal }): Promise<{
    status: number;
    headers?: { get(name: string): string | null };
    json(): Promise<unknown>;
  }>;
}

export interface GitHubClient {
  /** 拉一批事件，返回新的读位置；items 可以乱序、可以重复（去重在这里做）。 */
  list(cursor: string | undefined): Promise<{ items: GitHubEvent[]; cursor: string; skipped?: number }>;
}

export interface GitHubSourceOptions {
  client: GitHubClient;
  cursors: Cursors;
  agentLogins: readonly string[];
  /** 一次最多收多少条，防止第一轮把整个仓库塞进域里（默认 50）。 */
  maxPerPoll?: number;
  /** 读位置在 kv 里的键；一个 Source 实例一个。 */
  cursorKey?: string;
}

export interface PollResult {
  triggers: Trigger[];
  /** 被跳过（畸形/非本仓库/重复）的条数，供健康项报数。 */
  skipped: number;
  cursor?: string;
}

export class GitHubSource {
  private readonly options: GitHubSourceOptions;
  private readonly seen = new Set<string>();

  constructor(options: GitHubSourceOptions) {
    this.options = options;
  }

  /** 拉一轮。永不抛：读失败交给调用方（pass）记健康项，Source 不自己重试。 */
  async poll(): Promise<PollResult> {
    const key = this.options.cursorKey ?? "github-cursor";
    const cursor = this.options.cursors.get(key);
    const page = await this.options.client.list(cursor);
    const limit = Math.max(1, this.options.maxPerPoll ?? 50);
    const triggers: Trigger[] = [];
    let skipped = page.skipped ?? 0;
    for (const event of page.items) {
      const trigger = toTrigger(event, { agentLogins: this.options.agentLogins });
      if (this.seen.has(trigger.id)) {
        skipped += 1;
        continue;
      }
      if (triggers.length >= limit) {
        skipped += 1;
        continue;
      }
      this.seen.add(trigger.id);
      triggers.push(trigger);
    }
    // 只有真的把这一页读完才前进读位置；超限的条目下一轮会再来（seen 已挡住重复）。
    if (triggers.length < limit || page.items.length <= limit) this.options.cursors.set(key, page.cursor);
    return { triggers, skipped, cursor: page.cursor };
  }
}
