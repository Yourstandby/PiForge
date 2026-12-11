/**
 * createSuperagentHost：宿主接线（一处组装，别在别处再拼一遍）。
 *
 * 宿主只需要给三样东西：`spawnSubagent`、`complete`、以及设置（仓库、名单、模式）。
 * 其余（库、队列、pass、policy、source、outbox）都在这里按固定顺序装好——
 * 因为顺序错了会出"派两次"或"复活已结束工单"，那是查一天的那种 bug。
 */
import type { GitHubClient } from "./sources/github/poll.ts";
import { createGitHubClient } from "./sources/github/client.ts";
import { createGitHubChannel } from "./sources/github/channel.ts";
import { GitHubSource } from "./sources/github/poll.ts";
import { PromptAssessor } from "./assessor.ts";
import { createPolicy, type AcceptMode, type AdmissionRow } from "./policy.ts";
import { SuperagentRuntime } from "./runtime.ts";
import type { SendResult } from "./outbox.ts";
import type { FetchLike } from "./sources/github/poll.ts";

export interface SuperagentHostConfig {
  stateDir: string;
  /** 例如 `acme/app`。 */
  repo: string;
  token?: string;
  /** agent 在这个仓库上的账号：@ 它们才算"明确请求"。 */
  agentLogins: string[];
  /** 允许发起工作的人。 */
  allowed: string[];
  bots?: string[];
  enabledRules?: string[];
  acceptMode: AcceptMode;
  admission?: Record<string, AdmissionRow>;
  /** 每个工单的执行目录根；默认 `<stateDir>/work`。 */
  execRoot?: string;
  concurrency?: number;
  /** 一次文本补全（研判用）。 */
  complete: (prompt: string) => Promise<string>;
  /** 派活给子 Agent（生产包 `spawnSubagent`）。 */
  spawnSubagent: (input: { name: string; task: string; cwd: string }) => Promise<{ ok: boolean; text: string; error?: string }>;
  stopSubagent?: (name: string) => boolean;
  /** 执行目录准备：接 `git worktree add` 就放这里（默认只是 mkdir）。 */
  prepareDir?: (ticket: { id: string; execution?: { directory: string } }) => void | Promise<void>;
  fetch?: FetchLike;
  baseUrl?: string;
  intervalMs?: number;
  maintenanceIntervalMs?: number;
  retentionDays?: number;
  log?: (message: string) => void;
  /** 测试可换成假的客户端；不给就按 repo/token 造真的。 */
  client?: GitHubClient;
}

export interface SuperagentHost {
  runtime: SuperagentRuntime;
  assessor: PromptAssessor;
}

export function createSuperagentHost(config: SuperagentHostConfig): SuperagentHost {
  // runtime 先于 assessor 建，但 Engine 构造时就要 assessor：用 holder 打破这个环。
  const holder: { runtime?: SuperagentRuntime; assessor?: PromptAssessor } = {};
  // 读位置存在库的 kv 里；库要等 runtime 造出来才有，所以这里用惰性引用。
  const cursors = {
    get: (key: string) => holder.runtime!.store.kv.get(key),
    set: (key: string, value: string) => holder.runtime!.store.kv.set(key, value),
  };
  const policyRules = {
    version: `${config.repo}:${config.acceptMode}:${config.allowed.join(",")}`,
    acceptMode: config.acceptMode,
    allowed: config.allowed,
    bots: config.bots ?? [],
    enabledRules: config.enabledRules ?? [],
    ...(config.admission ? { admission: config.admission } : {}),
  };
  // 接收范围按事件类型分行：Issue、PR 各一行，与面板的 admission 表一一对应。
  const scope = {
    scope: (input: { source: string; meta: Record<string, unknown> }) => {
      const kind = String(input.meta.kind ?? "issue");
      return { listened: true as const, observed: false, row: kind === "pull_request" ? "pull_request" : "issue" };
    },
  };
  const client = config.client ?? createGitHubClient({ repo: config.repo, token: config.token, fetch: config.fetch, baseUrl: config.baseUrl });

  const source = new GitHubSource({ client, cursors, agentLogins: config.agentLogins });
  const channel = createGitHubChannel({ token: config.token, fetch: config.fetch, baseUrl: config.baseUrl });

  const runtime = new SuperagentRuntime({
    stateDir: config.stateDir,
    ...(config.execRoot ? { root: config.execRoot } : {}),
    // paused 每次现读：暂停开关是运行期状态，不能焊进规则对象里。
    policy: () => createPolicy({ ...policyRules, paused: holder.runtime?.isPaused() ?? false }, scope),
    scope,
    // 研判器要在 runtime 之后建（它回调 engine），但 Engine 构造时就要 assessor：
    // 用一个转发壳，真正的方法在下面赋上。
    assessor: { request: (candidate) => holder.assessor!.request(candidate), release: (evalId) => holder.assessor!.release(evalId) },
    send: (message): Promise<SendResult> => channel(message),
    spawn: config.spawnSubagent,
    ...(config.stopSubagent ? { stopWorker: config.stopSubagent } : {}),
    ...(config.prepareDir ? { prepareDir: config.prepareDir as never } : {}),
    ...(config.concurrency ? { concurrency: config.concurrency } : {}),
    ...(config.intervalMs ? { intervalMs: config.intervalMs } : {}),
    ...(config.maintenanceIntervalMs !== undefined ? { maintenanceIntervalMs: config.maintenanceIntervalMs } : {}),
    ...(config.retentionDays !== undefined ? { retentionDays: config.retentionDays } : {}),
    ...(config.log ? { log: config.log } : {}),
    sources: [source],
  });
  const assessor = new PromptAssessor({
    complete: config.complete,
    policy: () => createPolicy(policyRules, scope),
    engine: () => runtime.engine,
    ...(config.log ? { log: config.log } : {}),
  });
  holder.runtime = runtime;
  holder.assessor = assessor;
  return { runtime, assessor };
}
