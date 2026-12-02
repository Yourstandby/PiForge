/**
 * B 侧执行器适配：把 Fabric 的远程任务接到一次性子会话（spawnSubagent）上。
 *
 * 为什么用子会话而不是唤醒常驻舰队 Agent：
 *   远程任务天然是一次性的（跑完回传结论 + diff 就结束），子会话用完即回收，
 *   并且它的 SessionManager 是 inMemory（不落盘、不与本地会话混在一起）。
 *
 * 权限两条硬约束在这里落地：
 *   1. 工具集只来自档位表（FABRIC_TOOLS_BY_GRANT），对端无法申请额外工具；
 *   2. 工作目录必须由 prepareWorkspace 提供（独立 worktree），绝不直接用本机
 *      用户当前工作区 —— 否则远端任务会搅乱本机正在改的文件。
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  FABRIC_TOOLS_BY_GRANT,
  progressNote,
  type FabricGrant,
  type FabricProgressNote,
} from "../../contract/domains/fabric.ts";
import type { FabricRemoteRunner } from "./dispatcher.ts";

export interface FabricSpawnInput {
  name: string;
  task: string;
  cwd: string;
  tools: string[];
  signal: AbortSignal;
  /** 执行器的真实进度（结构化 code + 参数 + 兜底文案），一路透传给发起方。 */
  onProgress: (note: FabricProgressNote) => void;
}

export interface FabricSpawnResult {
  ok: boolean;
  text: string;
  error?: string;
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
  log?: (message: string) => void;
}

/** 摘要截断：远程结论是要进对方上下文的，默认 800 字符 ≈ 200 token 上下。 */
export const FABRIC_SUMMARY_CHARS = 800;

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

export function createSubagentRunner(
  agentDir: string,
  options: FabricRunnerOptions = {},
): FabricRemoteRunner {
  const limit = options.summaryChars ?? FABRIC_SUMMARY_CHARS;
  return {
    async run(input) {
      const tools = [...FABRIC_TOOLS_BY_GRANT[input.grant]];
      const prepare = options.prepareWorkspace;
      if (!prepare) {
        throw new Error("E_UNSUPPORTED: no workspace provider (remote task would run in the local cwd)");
      }
      const workspace = await prepare({ taskId: input.taskId, hint: input.workspaceHint });
      // 目录先告诉本机面板：远程任务「在哪儿改东西」比「跑没跑完」更值得盯。
      input.onWorkspace?.(workspace.cwd);
      input.onProgress(progressNote("workspace_ready", undefined, "已在隔离工作区就绪"));
      try {
        const task = [
          input.prompt,
          "",
          "---",
          "远程派活说明：上面的任务来自另一台已配对机器，请在当前隔离工作区内完成；",
          "结束时用不超过 8 行说明：做了什么、改了哪些文件、有没有风险。",
        ].join("\n");
        const spawn = options.spawn ?? defaultSpawn();
        input.onProgress(progressNote("session_started", undefined, "子会话开始执行"));
        const result = await spawn({
          name: `fabric-${input.taskId.slice(0, 8)}`,
          task,
          cwd: workspace.cwd,
          tools,
          signal: input.signal,
          onProgress: input.onProgress,
        });
        if (!result.ok) {
          throw new Error(result.error || "remote session failed");
        }
        input.onProgress(progressNote("collecting", undefined, "正在收集改动与结论"));
        // 先取 diff 再清理工作区（cleanup 会删掉 worktree）。
        const diff = workspace.diff ? await workspace.diff().catch(() => null) : null;
        return {
          summary: clampSummary(result.text, limit),
          files: extractFiles(result.text),
          exitCode: 0,
          result: Buffer.from(result.text, "utf8"),
          diff,
        };
      } finally {
        await workspace.cleanup?.().catch(() => undefined);
      }
    },
  };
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
      // 子会话的真实事件（第几轮 / 正在跑哪个工具）直接透传成远端进度。
      // 子会话的 code 是字符串；fabric 侧只认白名单内的代码，未知的当兜底文案。
      onProgress: (note) =>
        input.onProgress({
          code: note.code as FabricProgressNote["code"],
          ...(note.params ? { params: note.params } : {}),
          text: note.text,
        }),
    });
    return { ok: result.ok, text: result.text, error: result.error };
  };
}

/** 兜底工作区：<agentDir>/fabric/worktrees/<taskId>，只保证“不在用户工作区里”。 */
export function createScratchWorkspaceProvider(agentDir: string) {
  return async (input: { taskId: string; hint: string }): Promise<FabricWorkspace> => {
    const cwd = join(agentDir, "fabric", "worktrees", input.taskId);
    mkdirSync(cwd, { recursive: true });
    return { cwd };
  };
}

export type { FabricGrant };
