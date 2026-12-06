/**
 * B 侧执行器适配：把 Fabric 的远程任务接到子会话（spawnSubagent）上。
 *
 * 两种生命周期的区别是这套设计的核心：
 *   1. 一次性任务（默认）：跑完回传结论 + diff 就结束，工作区立刻回收；
 *   2. 续跑会话（continuable）：保留工作区 + 消息快照，后续 followup 在**同一份
 *      上下文**上接着干——跨平台复杂任务（改一半要人补一句需求、跑失败要重试）
 *      靠它才不会每次都从零开始。
 *
 * 为什么续跑用「消息快照重放」而不是常驻 AgentSession：
 *   常驻会话要跨小时持有 session/进程句柄，B 侧重启、断线、超时都要额外对账，
 *   还会让「谁在占我的机器」变得不可解释。重放只是把上一轮的 messages 灌进新会话，
 *   语义等价（每轮本来就要重发上下文），却不需要任何长期资源；代价是没有 prompt cache。
 *
 * 权限两条硬约束在这里落地：
 *   1. 工具集只来自档位表（FABRIC_TOOLS_BY_GRANT），对端无法申请额外工具；
 *   2. 工作目录必须由 prepareWorkspace 提供（独立 worktree），绝不直接用本机
 *      用户当前工作区 —— 否则远端任务会搅乱本机正在改的文件。
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  FABRIC_MAX_FOLLOWUPS,
  FABRIC_SESSION_CONTEXT_TOKENS,
  FABRIC_SESSION_MAX_MESSAGES,
  FABRIC_SESSION_TTL_MS,
  FABRIC_TOOLS_BY_GRANT,
  progressNote,
  type FabricGrant,
  type FabricProgressNote,
} from "../../contract/domains/fabric.ts";
import type { FabricRemoteResult, FabricRemoteRunner } from "./dispatcher.ts";

export interface FabricSpawnInput {
  name: string;
  task: string;
  cwd: string;
  tools: string[];
  signal: AbortSignal;
  /** 执行器的真实进度（结构化 code + 参数 + 兜底文案），一路透传给发起方。 */
  onProgress: (note: FabricProgressNote) => void;
  /** 上一轮的消息快照：空 = 新会话。 */
  history?: readonly unknown[];
  /** 轮数上限：null = 无硬上限（跨机长任务由空转阀 + 超时兜底）。 */
  maxTurns?: number | null;
  /** 单个子会话的超时（必须盖得住 deadline，否则长任务会被子会话阀门提前杀掉）。 */
  timeoutMs?: number;
  /** 上下文熔断阈值：续跑带历史，沿用一次性任务的 10k 会在第二轮就打断。 */
  contextBudgetTokens?: number;
}

export interface FabricSpawnResult {
  ok: boolean;
  text: string;
  error?: string;
  /** 本轮结束时的消息快照：续跑把它带回下一轮。 */
  messages?: readonly unknown[];
}

export interface FabricWorkspace {
  cwd: string;
  /** 收集改动（worktree 才有）：回传成 diff 产物，发起方据此决定合不合。 */
  diff?: () => Promise<Buffer | null>;
  cleanup?: () => Promise<void>;
}

export interface FabricRunnerOptions {
  /** 默认实现走 spawnSubagent；测试注入假实现。 */
  spawn?: (input: FabricSpawnInput) => Promise<FabricSpawnResult>;
  /**
   * 为远程任务准备隔离工作目录（独立 worktree）。不给就拒绝执行——
   * 「在别人正在改的目录里跑远程任务」是这套机制里最贵的错误。
   */
  prepareWorkspace?: (input: { taskId: string; hint: string }) => Promise<FabricWorkspace>;
  /** 回传摘要的字符上限：进 A 的上下文，必须短。 */
  summaryChars?: number;
  /** 续跑会话空闲多久回收（默认 15 分钟）。 */
  sessionTtlMs?: number;
  /** 子会话超时（默认 30 分钟）：必须 >= long 档 deadline，否则长任务必被误杀。 */
  spawnTimeoutMs?: number;
  /** 每轮的子会话轮数上限（默认 null：跨机任务不该被 6 轮阀门截断）。 */
  maxTurnsPerRound?: number | null;
  /** 每轮上下文预算（默认 60k：续跑带历史，10k 不够）。 */
  contextBudgetTokens?: number;
  now?: () => number;
  log?: (message: string) => void;
}

/** 摘要截断：远程结论是要进对方上下文的，默认 800 字符 ≈ 200 token 上下。 */
export const FABRIC_SUMMARY_CHARS = 800;

/** 子会话默认超时：与 long 档 deadline 对齐，真正的兜底是派活方的 deadline。 */
export const FABRIC_SPAWN_TIMEOUT_MS = 30 * 60_000;

export function clampSummary(text: string, limit = FABRIC_SUMMARY_CHARS): string {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  if (normalized.length <= limit) return normalized;
  return `${normalized.slice(0, limit - 1)}…`;
}

/** 从子会话输出里提取「改了哪些文件」：只认相对路径，避免泄露本机绝对路径。 */
export function extractFiles(text: string, limit = 50): string[] {
  const files = new Set<string>();
  // 只切 ASCII 路径字符：中文标点（，：）自动成为分隔符，不会把前后文粘进来。
  const token = /[A-Za-z0-9_.@\-]+(?:\/[A-Za-z0-9_.@\-]+)+\.[A-Za-z0-9]{1,8}/g;
  for (const match of text.matchAll(token)) {
    const candidate = match[0].replace(/^\.\//, "");
    if (candidate.startsWith("/") || candidate.includes("..")) continue;
    files.add(candidate);
    if (files.size >= limit) break;
  }
  return [...files];
}

/** 一条活着的续跑会话：工作区 + 消息快照 + 累计改动文件。 */
export interface FabricLiveSession {
  sessionId: string;
  workspace: FabricWorkspace;
  messages: readonly unknown[];
  files: Set<string>;
  rounds: number;
  createdAt: number;
  lastUsedAt: number;
}

interface RoundResult {
  summary: string;
  text: string;
  files: string[];
  diff: Buffer | null;
  messages: readonly unknown[];
}

/** 把历史裁到最近 N 条：续跑要「记得」，但不能把对端上下文撑爆。 */
function trimHistory(messages: readonly unknown[]): readonly unknown[] {
  if (messages.length <= FABRIC_SESSION_MAX_MESSAGES) return messages;
  return messages.slice(-FABRIC_SESSION_MAX_MESSAGES);
}

/** 首轮与续跑的说明必须不同：续跑不能再说「这是新任务」，否则子会话会重做一遍。 */
export function buildRemoteTaskText(prompt: string, round: number): string {
  if (round === 0) {
    return [
      prompt,
      "",
      "---",
      "远程派活说明：上面的任务来自另一台已配对机器，请在当前隔离工作区内完成；",
      "结束时用不超过 8 行说明：做了什么、改了哪些文件、有没有风险。",
    ].join("\n");
  }
  return [
    prompt,
    "",
    "---",
    `续跑说明（第 ${round + 1} 轮）：这是同一任务的继续，前面几轮已经在这个工作区里改过文件。`,
    "先看当前状态再动手，不要重做已完成的部分；结束时同样用不超过 8 行说明本轮增量进展。",
  ].join("\n");
}

export function createSubagentRunner(
  agentDir: string,
  options: FabricRunnerOptions = {},
): FabricRemoteRunner {
  const limit = options.summaryChars ?? FABRIC_SUMMARY_CHARS;
  const now = options.now ?? (() => Date.now());
  const ttl = options.sessionTtlMs ?? FABRIC_SESSION_TTL_MS;
  const spawnTimeoutMs = options.spawnTimeoutMs ?? FABRIC_SPAWN_TIMEOUT_MS;
  const maxTurnsPerRound =
    options.maxTurnsPerRound === undefined ? null : options.maxTurnsPerRound;
  const contextBudgetTokens = options.contextBudgetTokens ?? FABRIC_SESSION_CONTEXT_TOKENS;
  const sessions = new Map<string, FabricLiveSession>();
  const spawn = () => options.spawn ?? defaultSpawn();
  void agentDir;

  async function releaseSession(sessionId: string): Promise<boolean> {
    const session = sessions.get(sessionId);
    if (!session) return false;
    sessions.delete(sessionId);
    await session.workspace.cleanup?.().catch(() => undefined);
    options.log?.( `[fabric] 回收续跑会话 ${sessionId}（${session.rounds} 轮）`);
    return true;
  }

  /** 跑一轮：工作区由调用方给，历史由调用方给，这里只负责「执行 + 收改动」。 */
  async function execute(input: {
    taskId: string;
    prompt: string;
    grant: FabricGrant;
    workspace: FabricWorkspace;
    history: readonly unknown[];
    round: number;
    signal: AbortSignal;
    onProgress: (note: FabricProgressNote) => void;
  }): Promise<RoundResult> {
    // 工具集只来自档位表：对端传什么都不加。
    const tools = [...FABRIC_TOOLS_BY_GRANT[input.grant]];
    input.onProgress(
      progressNote(
        input.round === 0 ? "session_started" : "session_resumed",
        { round: input.round + 1 },
        input.round === 0 ? "子会话开始执行" : `第 ${input.round + 1} 轮续跑开始`,
      ),
    );
    const result = await spawn()({
      name: `fabric-${input.taskId.slice(0, 8)}`,
      task: buildRemoteTaskText(input.prompt, input.round),
      cwd: input.workspace.cwd,
      tools,
      signal: input.signal,
      onProgress: input.onProgress,
      history: input.history,
      maxTurns: maxTurnsPerRound,
      timeoutMs: spawnTimeoutMs,
      contextBudgetTokens,
    });
    if (!result.ok) throw new Error(result.error || "remote session failed");
    input.onProgress(progressNote("collecting", undefined, "正在收集改动与结论"));
    // 先取 diff 再回收工作区（cleanup 会删掉 worktree）。
    const diff = input.workspace.diff ? await input.workspace.diff().catch(() => null) : null;
    return {
      summary: clampSummary(result.text, limit),
      text: result.text,
      files: extractFiles(result.text),
      diff,
      messages: trimHistory(result.messages ?? input.history),
    };
  }

  const runner: FabricRemoteRunner = {
    async run(input) {
      const prepare = options.prepareWorkspace;
      if (!prepare) {
        throw new Error("E_UNSUPPORTED: no workspace provider (remote task would run in the local cwd)");
      }
      const workspace = await prepare({ taskId: input.taskId, hint: input.workspaceHint });
      // 目录先告诉本机面板：远程任务「在哪儿改东西」比「跑没跑完」更值得盯。
      input.onWorkspace?.(workspace.cwd);
      input.onProgress(progressNote("workspace_ready", undefined, "已在隔离工作区就绪"));
      // 只有发起方明确要求「可续跑」且给了会话 id 时才保留工作区。
      const sessionId = typeof input.sessionId === "string" ? input.sessionId : "";
      const continuable = input.continuable === true && /^[0-9a-f]{16}$/.test(sessionId);
      try {
        const round = await execute({
          taskId: input.taskId,
          prompt: input.prompt,
          grant: input.grant,
          workspace,
          history: [],
          round: 0,
          signal: input.signal,
          onProgress: input.onProgress,
        });
        if (continuable) {
          await releaseSession(sessionId);
          sessions.set(sessionId, {
            sessionId,
            workspace,
            messages: round.messages,
            files: new Set(round.files),
            rounds: 1,
            createdAt: now(),
            lastUsedAt: now(),
          });
          options.log?.(`[fabric] 保留续跑会话 ${sessionId}（15 分钟无 followup 自动回收）`);
        } else {
          await workspace.cleanup?.().catch(() => undefined);
        }
        return {
          summary: round.summary,
          files: round.files,
          exitCode: 0,
          result: Buffer.from(round.text, "utf8"),
          diff: round.diff,
          sessionId: continuable ? sessionId : null,
        };
      } catch (error) {
        // 失败也不留垃圾：续跑会话只有成功开始过才有意义。
        await workspace.cleanup?.().catch(() => undefined);
        throw error;
      }
    },

    async continue(input) {
      const session = sessions.get(input.sessionId);
      if (!session) {
        throw new Error(
          "E_NO_SESSION: 对端已经没有这个会话（过期 / 重启 / 被回收）。请改用新任务重新派活。",
        );
      }
      if (session.rounds >= FABRIC_MAX_FOLLOWUPS) {
        throw new Error(
          `E_SESSION_LIMIT: 会话已达 ${FABRIC_MAX_FOLLOWUPS} 轮上限，请收尾或新开一个任务。`,
        );
      }
      session.lastUsedAt = now();
      const round = await execute({
        taskId: input.taskId,
        prompt: input.prompt,
        grant: input.grant,
        workspace: session.workspace,
        history: session.messages,
        round: session.rounds,
        signal: input.signal,
        onProgress: input.onProgress,
      });
      session.messages = round.messages;
      session.rounds += 1;
      for (const file of round.files) session.files.add(file);
      return {
        summary: round.summary,
        files: [...session.files],
        exitCode: 0,
        result: Buffer.from(round.text, "utf8"),
        diff: round.diff,
        sessionId: session.sessionId,
      };
    },

    async release(sessionId) {
      await releaseSession(sessionId);
    },

    /** 空闲回收：由宿主定时调用（service.sweep）。返回被回收的会话 id。 */
    async sweep(at = now()) {
      const released: string[] = [];
      for (const session of [...sessions.values()]) {
        if (at - session.lastUsedAt <= ttl) continue;
        if (await releaseSession(session.sessionId)) released.push(session.sessionId);
      }
      return released;
    },

    async releaseAll() {
      for (const sessionId of [...sessions.keys()]) await releaseSession(sessionId);
    },

    hasSession(sessionId) {
      return sessions.has(sessionId);
    },
  };
  return runner;
}

/** 默认执行器：动态 import，避免 fabric 模块把 Pi SDK 拖进任何冷启动路径。 */
function defaultSpawn() {
  return async (input: FabricSpawnInput): Promise<FabricSpawnResult> => {
    const { spawnSubagent } = await import("../subagents.ts");
    const result = await spawnSubagent({
      name: input.name,
      task: input.task,
      cwd: input.cwd,
      parentSessionId: `fabric-${input.name}`,
      tools: input.tools,
      signal: input.signal,
      ...(input.history ? { history: input.history } : {}),
      maxTurns: input.maxTurns ?? null,
      ...(input.timeoutMs ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.contextBudgetTokens ? { contextBudgetTokens: input.contextBudgetTokens } : {}),
      // 子会话的真实事件（第几轮 / 正在跑哪个工具）直接透传成远端进度。
      // 子会话的 code 是字符串；fabric 侧只认白名单内的代码，未知的当兜底文案。
      onProgress: (note) =>
        input.onProgress({
          code: note.code as FabricProgressNote["code"],
          ...(note.params ? { params: note.params } : {}),
          text: note.text,
        }),
    });
    return {
      ok: result.ok,
      text: result.text,
      error: result.error,
      ...(result.messages ? { messages: result.messages } : {}),
    };
  };
}

/** 兜底工作区：`<agentDir>/fabric/worktrees/<taskId>`，只保证“不在用户工作区里”。 */
export function createScratchWorkspaceProvider(agentDir: string) {
  return async (input: { taskId: string; hint: string }): Promise<FabricWorkspace> => {
    const cwd = join(agentDir, "fabric", "worktrees", input.taskId);
    mkdirSync(cwd, { recursive: true });
    return { cwd };
  };
}

export type { FabricGrant };
