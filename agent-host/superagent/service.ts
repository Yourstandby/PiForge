/**
 * service：把 superagent 变成 Host 里的一个可选后台服务。
 *
 * 两条纪律：
 *   1. **默认关闭**：没有 `PIFORGE_SUPERAGENT=1` 就什么都不做，行为与没装这个模块完全一致；
 *   2. **缺提供者就只记一行不启动**：Host 还没注册 `complete` / `spawnSubagent` 时不假装跑一半，
 *      否则会出现"拉到了事件、研判永远 unavailable"这种最难查的半死状态。
 */
import { join } from "node:path";
import type { Overview } from "./views.ts";
import { cardOf } from "./card.ts";
import type { SuperagentCard } from "../../contract/domains/superagent.ts";
import type { SuperagentRuntime } from "./runtime.ts";
import type { AcceptMode } from "./policy.ts";
import type { GitHubClient } from "./sources/github/poll.ts";
import { createSuperagentHost, type SuperagentHostConfig } from "./host.ts";
import { createSubagentSpawn } from "./adapters/subagent-spawn.ts";
import { createTextComplete } from "./adapters/subagent-complete.ts";

/** Host 必须提供的两个能力：一次文本补全、一次派活。 */
export interface SuperagentProviders {
  complete: (prompt: string) => Promise<string>;
  spawnSubagent: (input: { name: string; task: string; cwd: string }) => Promise<{ ok: boolean; text: string; error?: string }>;
  stopSubagent?: (name: string) => boolean;
  prepareDir?: SuperagentHostConfig["prepareDir"];
}

let providers: SuperagentProviders | undefined;
/** RPC 传来的「这张卡片挂在哪个会话上」：优先用它当父会话。 */
let preferredSessionId: string | undefined;

/**
 * 选父会话：先看 RPC 指定的那个（且必须还活着），再退到「根会话」，最后才第一个活会话。
 *
 * 为什么要"根会话"这一档：多会话并行时，第一个活会话可能是个子会话；
 * 拿它当父级，派出去的东西会挂在别人的树下面。根会话（没有父级的那个）才是工作台的主线。
 */
export function pickSessionId(
  preferred: string | undefined,
  live: readonly { sessionId: string; parentSessionId?: string | null }[],
): string | undefined {
  if (preferred && live.some((session) => session.sessionId === preferred)) return preferred;
  const root = live.find((session) => !session.parentSessionId);
  return root?.sessionId ?? live[0]?.sessionId;
}

/** RPC 每次访问都报一次自己挂在哪个会话上（幂等）。 */
export function setPreferredSession(sessionId: string | undefined): void {
  if (sessionId) preferredSessionId = sessionId;
}
let running: SuperagentRuntime | undefined;
/** 上次启动尝试的日志器；注册晚于启动时用它补一次启动。 */
let pendingLog: ((message: string) => void) | undefined;
let pendingStateDir: string | undefined;
/** 正在启动中的那次；并发调用共用它，绝不并行开第二个库。 */
let starting: Promise<SuperagentRuntime | undefined> | undefined;

/**
 * 自动接线：Host 没显式注册时，用现成的子 Agent 与活会话自己装一个。
 *
 * 为什么能这么干：
 *   - 派活就是 `spawnSubagent`，`parentSessionId` 从 RPC 会话注册表里取（优先第一个活会话）；
 *   - 研判的"一次文本补全"也用同一次短会话，不必另接模型通道。
 * 显式注册优先：一旦有人调了 registerSuperagentProviders，这里就再不插手。
 */
async function autoWire(): Promise<boolean> {
  if (providers) return true;
  try {
    const [{ spawnSubagent }, { listRpcSessions }] = await Promise.all([
      import("../subagents.ts"),
      import("../rpc-manager.ts"),
    ]);
    const sessionId = () => pickSessionId(preferredSessionId, listRpcSessions());
    providers = {
      spawnSubagent: createSubagentSpawn({
        sessionId,
        spawnSubagent: (input) => spawnSubagent(input as Parameters<typeof spawnSubagent>[0]),
      }),
      complete: createTextComplete({
        run: async ({ prompt }) => {
          const parentSessionId = sessionId();
          if (!parentSessionId) throw new Error("没有可用会话，研判无法进行");
          const result = await spawnSubagent({
            name: "superagent-assess",
            task: prompt,
            cwd: process.cwd(),
            parentSessionId,
          } as Parameters<typeof spawnSubagent>[0]);
          return result.text;
        },
      }),
    };
    return true;
  } catch (error) {
    pendingLog?.(`[superagent] 自动接线失败: ${String(error)}`);
    return false;
  }
}

/** 先试用自动接线，再决定是否启动。RPC 入口也会调它：有会话了才真正跑起来。 */
export async function ensureSuperagentStarted(log: (message: string) => void, defaultStateDir?: string): Promise<SuperagentRuntime | undefined> {
  if (running) return running;
  if (!superagentConfigFromEnv(process.env, defaultStateDir)) return undefined;
  await autoWire();
  if (!providers) return undefined;
  return startSuperagentFromEnv(log, defaultStateDir);
}

/** Host 启动完后注册一次；重复注册以最后一次为准（热重载/换模型时用）。 */
export function registerSuperagentProviders(next: SuperagentProviders): void {
  providers = next;
  // Host 常常先起服务、后才有会话可用：注册晚到时补一次启动，不让它永远停在"缺提供者"。
  // 用 setImmediate 而不是直接调：调用方往往紧接着自己显式启动一次，同步抢跑会拿到一次空启动的旧 promise。
  const log = pendingLog;
  const stateDir = pendingStateDir;
  if (log) setImmediate(() => { if (!running) void startSuperagentFromEnv(log, stateDir).catch(() => {}); });
}

export interface EnvConfig {
  stateDir: string;
  repo: string;
  token?: string;
  agentLogins: string[];
  allowed: string[];
  bots: string[];
  enabledRules: string[];
  acceptMode: AcceptMode;
  intervalMs?: number;
  retentionDays?: number;
}

const csv = (value: string | undefined): string[] =>
  (value ?? "").split(",").map((item) => item.trim()).filter(Boolean);

/**
 * 从环境变量读配置；`PIFORGE_SUPERAGENT=1` 才认为启用。
 * 返回 undefined 表示"没开"，调用方什么都不做。
 */
export function superagentConfigFromEnv(
  // 只要键值对，不要 NodeJS.ProcessEnv：测试能直接喂对象，也逼着这里只读它认识的键。
  env: Record<string, string | undefined> = process.env,
  defaultStateDir?: string,
): EnvConfig | undefined {
  if (env.PIFORGE_SUPERAGENT !== "1") return undefined;
  const repo = (env.PIFORGE_SUPERAGENT_REPO ?? "").trim();
  if (!repo) return undefined;
  const mode = (env.PIFORGE_SUPERAGENT_MODE ?? "observe").trim();
  const acceptMode: AcceptMode = mode === "auto" ? "auto" : mode === "off" ? "off" : "observe";
  return {
    stateDir: (env.PIFORGE_SUPERAGENT_STATE_DIR ?? (defaultStateDir ? join(defaultStateDir, "superagent") : join(process.cwd(), ".pi", "superagent"))).trim(),
    repo,
    ...(env.PIFORGE_SUPERAGENT_TOKEN ? { token: env.PIFORGE_SUPERAGENT_TOKEN } : {}),
    agentLogins: csv(env.PIFORGE_SUPERAGENT_AGENT_LOGINS),
    allowed: csv(env.PIFORGE_SUPERAGENT_ALLOWED),
    bots: csv(env.PIFORGE_SUPERAGENT_BOTS),
    enabledRules: csv(env.PIFORGE_SUPERAGENT_RULES),
    acceptMode,
    ...(env.PIFORGE_SUPERAGENT_INTERVAL_MS ? { intervalMs: Number(env.PIFORGE_SUPERAGENT_INTERVAL_MS) } : {}),
    ...(env.PIFORGE_SUPERAGENT_RETENTION_DAYS ? { retentionDays: Number(env.PIFORGE_SUPERAGENT_RETENTION_DAYS) } : {}),
  };
}

/** 用给定配置 + 提供者启动；测试直接走这一层（可注入假 client）。 */
export async function startSuperagent(
  config: EnvConfig & { client?: GitHubClient; log?: (message: string) => void },
  given: SuperagentProviders,
): Promise<SuperagentRuntime> {
  const host = createSuperagentHost({
    ...config,
    complete: given.complete,
    spawnSubagent: given.spawnSubagent,
    ...(given.stopSubagent ? { stopSubagent: given.stopSubagent } : {}),
    ...(given.prepareDir ? { prepareDir: given.prepareDir } : {}),
    ...(config.client ? { client: config.client } : {}),
  });
  await host.runtime.start();
  running = host.runtime;
  return host.runtime;
}

/** Host 启动时调：没开/缺提供者就返回 undefined，不抛。 */
export function startSuperagentFromEnv(log: (message: string) => void, defaultStateDir?: string): Promise<SuperagentRuntime | undefined> {
  // 两个写者同时开同一个库 = 灾难。已经在跑就复用，正在起就等它（注册晚到会走到这条路）。
  if (running) return Promise.resolve(running);
  if (starting) return starting;
  starting = startOnce(log, defaultStateDir).finally(() => { starting = undefined; });
  return starting;
}

async function startOnce(log: (message: string) => void, defaultStateDir?: string): Promise<SuperagentRuntime | undefined> {
  pendingLog = log;
  pendingStateDir = defaultStateDir;
  const config = superagentConfigFromEnv(process.env, defaultStateDir);
  if (!config) return undefined;
  if (!providers) {
    const wired = await autoWire();
    if (!wired || !providers) {
      log("[superagent] 已启用但拿不到 complete/spawnSubagent，跳过启动");
      return undefined;
    }
  }
  const resolved = providers;
  try {
    const runtime = await startSuperagent({ ...config, log }, resolved);
    log(`[superagent] 已启动 repo=${config.repo} mode=${config.acceptMode} state=${config.stateDir}`);
    return runtime;
  } catch (error) {
    log(`[superagent] 启动失败: ${String(error)}`);
    return undefined;
  }
}

/** Host 关停时调；没启动过就 no-op。 */
export async function stopSuperagent(): Promise<void> {
  // 启动还没落定就关：先等它开完再关，否则库会留在打开状态（Windows 上就是 EPERM）。
  if (starting) {
    try {
      await starting;
    } catch {
      // 启动失败就没什么可关的
    }
  }
  const runtime = running;
  running = undefined;
  if (!runtime) return;
  try {
    await runtime.stop();
  } catch {
    // 关停阶段吞掉：库已经关了再抛也没有意义。
  }
}

/** 面板/健康检查读这一个。 */
export function superagentOverview(): Overview | undefined {
  return running?.overview();
}

/** 暂停/恢复（RPC `superagent.pause`）。没启用时回 { enabled: false }，不做假动作。 */
export function superagentSetPaused(paused: boolean): { enabled: false } | { enabled: true; paused: boolean } {
  if (!running) return { enabled: false };
  return { enabled: true, paused: running.setPaused(paused) };
}

/**
 * 演示卡片：`PIFORGE_SUPERAGENT_DEMO=1` 时回一份假数据，用来验收版式/四态。
 *
 * 为什么需要它：真跑要先配 repo + token，而"卡片长什么样、会不会跳版"这件事
 * 不该等到有 token 才能看。假数据只走这一个开关，生产路径上没有任何假分支。
 */
export function demoOverview(): Overview {
  const at = new Date().toISOString();
  return {
    person: [{ id: "t-demo-1", title: "登录偶发 500（等人回答）", updatedAt: at, action: "answer", question: "改成哪种文案：'登录失效' 还是 '请重新登录'？" }],
    working: [{ id: "t-demo-2", title: "补一个 flaky test 的复现", updatedAt: at }],
    idle: [{ id: "t-demo-3", title: "把 CI 的缓存键改对", updatedAt: at }],
    wouldAccept: [{ decisionId: "d-demo", threadKey: "github:acme/app#12", at, title: "顺手修掉登录页的 500", scope: "src/auth/", rules: ["bug"], policyVersion: "p1" }],
    droppedMessages: [{ id: "m-demo", ticketId: "t-demo-3", reason: "channelGone", text: "这条结果本来要发到已删除的 issue" }],
    struggling: [{ kind: "reply", key: "m-demo-2", attempts: 3, error: "GitHub 502" }],
    counts: { open: 3, ended: 5, decisions: 12 },
  };
}

/** 卡片模型：真运行 → 真数据；演示开关 → 假数据；否则 `{ enabled: false }`（UI 不渲染）。 */
export function superagentCardFor(
  options: { mode?: "off" | "observe" | "auto"; paused?: boolean } = {},
): SuperagentCard | { enabled: false } {
  const overview = superagentOverview();
  if (overview) return cardOf(overview, options);
  if (process.env.PIFORGE_SUPERAGENT_DEMO === "1") return cardOf(demoOverview(), { mode: options.mode ?? "observe", ...options });
  return { enabled: false };
}

/** 卡片模型（RPC `superagent.overview` 直接回它）。 */
export function superagentCard(
  overview: Overview,
  options: { mode?: "off" | "observe" | "auto"; paused?: boolean } = {},
): SuperagentCard {
  return cardOf(overview, options);
}
