/**
 * Standalone orchestrator worker (v0.7.0 module 3).
 *
 * This file is launched as a separate OS process by orchestrator.ts. It owns
 * one AgentSession inside its assigned Git worktree and reports JSON lines on
 * stdout; it never receives the Host launch token or the Host's IPC objects.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import type { ThinkingLevel } from "./sdk-adapter.ts";
import {
  DefaultResourceLoader,
  SessionManager,
  createHostAgentSession,
  getAgentDir,
} from "./sdk-adapter.ts";
import { agentSessionDir } from "./agent-sessions.ts";
import { createOutputGuardExtension } from "./subagent-output-guard.ts";
import {
  CONVERGE_INSTRUCTION,
  budgetLine,
  evaluateBudget,
  overBudgetReport,
  resolveWorkerBudget,
} from "./worker-budget-gate.ts";
import type { SubagentToolCallView } from "../contract/domains/subagents.ts";
import { getSharedAuxRuntime } from "./aux-models.ts";
import type {
  OrchestratorWorkerConfig,
  OrchestratorWorkerMessage,
} from "./orchestrator-protocol.ts";
import { checkSubagentVerification } from "./subagent-verification.ts";
import { thinkingTextOf } from "./subagents.ts";
import { desktopBoardInlineExtension } from "./desktop-board-extension.ts";
import { setRemoteBoardTransport } from "./board-transport.ts";
import { WorkerBoardClient } from "./worker-board-client.ts";

/**
 * Worker 默认工具集：**不含 `bash`**。
 *
 * 写文件的三个工具在 Host 侧共享 `authorizePath` 策略，而命令执行没有任何路径
 * 围栏 —— 一个 `cd ..` 就能改到主干或别的 worktree。所以默认只给读写与检索，
 * 需要跑命令时由 spawn 调用方显式申请 `allowBash`。
 */
export const WORKER_TOOLS: readonly string[] = ["board", "read", "write", "edit", "grep", "find", "ls"];
export const WORKER_TOOLS_WITH_BASH: readonly string[] = [...WORKER_TOOLS, "bash"];

export function resolveWorkerTools(allowBash: boolean | undefined): string[] {
  return [...(allowBash === true ? WORKER_TOOLS_WITH_BASH : WORKER_TOOLS)];
}

function emit(message: OrchestratorWorkerMessage): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function textOfContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block): block is { type: "text"; text: string } =>
      Boolean(block) && typeof block === "object" &&
      (block as { type?: unknown }).type === "text" &&
      typeof (block as { text?: unknown }).text === "string",
    )
    .map((block) => block.text)
    .join("\n");
}

function changedFiles(cwd: string): string[] {
  try {
    const output = execFileSync("git", ["status", "--porcelain"], {
      cwd,
      encoding: "utf8",
      windowsHide: true,
      timeout: 5_000,
    });
    return output
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(0, 200);
  } catch {
    return [];
  }
}

function workerPrompt(config: OrchestratorWorkerConfig): string {
  return [
    "You are an isolated PiForge orchestration worker running in your own Git worktree.",
    `Task: ${config.task}`,
    `Worktree: ${config.cwd}`,
    "Work only inside this worktree. Do not touch sibling worktrees or the parent repository.",
    config.allowBash === true
      ? "You may edit files and run commands (bash is enabled) in this worktree. Verify your changes with tests or a build when possible."
      : "You may edit files in this worktree, but bash is NOT available: use read/grep/find/ls/write/edit only, and state clearly in your report what you could not verify without running commands.",
    "Finish with a concise report: what changed, files/paths, commands run, verification evidence, and any remaining risk.",
    // 预算提前告知：等撞到 85% 才第一次听说有预算，已经晚了。
    budgetLine(config.contextBudgetTokens),
  ]
    .filter((line) => line.length > 0)
    .join("\n");
}

async function main(): Promise<void> {
  const configPath = process.env.PIFORGE_ORCHESTRATOR_CONFIG_PATH;
  if (!configPath) throw new Error("PIFORGE_ORCHESTRATOR_CONFIG_PATH is required");
  const config = JSON.parse(readFileSync(configPath, "utf8")) as OrchestratorWorkerConfig;
  if (config.version !== 1) throw new Error("unsupported orchestrator worker config version");

  const agentDir = getAgentDir();
  const toolCalls: SubagentToolCallView[] = [];
  let output = "";

  /**
   * 黑板：worker 自己算不出 seq（会和别的 worker 撞号），所以所有调用都发回 Host。
   * stdin 上收 Host 的应答，stdout 上发请求 —— 和进度上报共用同一条 JSONL 协议。
   */
  const boardClient = new WorkerBoardClient(emit);
  if (config.board) setRemoteBoardTransport((call) => boardClient.request(call.op, call.input));
  process.stdin.setEncoding("utf8");
  let stdinBuffer = "";
  process.stdin.on("data", (chunk: string) => {
    stdinBuffer += chunk;
    let index = stdinBuffer.indexOf("\n");
    while (index >= 0) {
      const line = stdinBuffer.slice(0, index).trim();
      stdinBuffer = stdinBuffer.slice(index + 1);
      if (line) {
        try {
          const frame = JSON.parse(line) as OrchestratorWorkerMessage;
          if (frame.type === "board-result") boardClient.settle(frame);
        } catch {
          // 坏行（半截写入 / Host 版本不一致）：忽略，等待中的请求会按超时收场。
        }
      }
      index = stdinBuffer.indexOf("\n");
    }
  });

  const resourceLoader = new DefaultResourceLoader({
    cwd: config.cwd,
    agentDir,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    // worker 没有 Host 那一整套桌面扩展，但要自带黑板工具和工具输出闸门
    // （worker 跑的是最重的活，一次大 read 就能顶满窗口）。
    extensionFactories: [desktopBoardInlineExtension(), createOutputGuardExtension()],
  });
  await resourceLoader.reload();

  const runtime = await getSharedAuxRuntime();
  const model = config.provider && config.modelId
    ? runtime.getModel(config.provider, config.modelId)
    : undefined;
  const { session } = await createHostAgentSession({
    cwd: config.cwd,
    agentDir,
    // 子 agent 不是「用户项目」：会话写进独立根目录，侧栏与主 sessions 都看不见。
    sessionManager: SessionManager.create(config.cwd, agentSessionDir(config.cwd)),
    resourceLoader,
    modelRuntime: runtime,
    tools: resolveWorkerTools(config.allowBash),
    ...(model ? { model } : {}),
    ...(config.thinkingLevel ? { thinkingLevel: config.thinkingLevel as ThinkingLevel } : {}),
  });

  // 用量累加：每轮 assistant 消息带回来的 usage 加起来，随 finished 回传给 Host。
  // 少了这一步，项目级的 tokenCap 就是个永远不触发的数字。
  const usage = { input: 0, cacheRead: 0, output: 0, cost: 0 };

  /**
   * 两级闸门：85% 要它收口（不是要它停），100% 直接停并交报告。
   * 只在转换点各触发一次，否则每轮都会重复插同一句话。
   */
  const budgetTokens = resolveWorkerBudget(config.contextBudgetTokens);
  let converged = false;
  let overBudget = false;
  const checkBudget = (): void => {
    if (overBudget) return;
    const used = session.getContextUsage()?.tokens ?? 0;
    switch (evaluateBudget(used, budgetTokens)) {
      case "converge":
        if (!converged) {
          converged = true;
          void session.steer(CONVERGE_INSTRUCTION).catch(() => {
            // 插不进 steer 也不致命：它至少还在 budgetTokens 之下。
          });
        }
        break;
      case "stop":
        overBudget = true;
        void session.abort().catch(() => {
          // abort 失败也照常走收尾分支。
        });
        break;
      default:
        break;
    }
  };

  session.subscribe((event) => {
    if (event.type === "message_end" && event.message.role === "assistant") {
      const reported = event.message.usage;
      if (reported) {
        usage.input += reported.input ?? 0;
        usage.cacheRead += reported.cacheRead ?? 0;
        usage.output += reported.output ?? 0;
        usage.cost += reported.cost?.total ?? 0;
      }
      const text = textOfContent(event.message.content).trim();
      const thinking = thinkingTextOf(event.message);
      if (text) {
        output = text;
        emit({ type: "progress", text: thinking ? thinking + "\n\n" + text : text });
      } else if (thinking) {
        /* 只有推理没有正文时也要上报：否则 worker 在"想"的阶段，看板一片空白。 */
        emit({ type: "progress", text: thinking });
      }
      // 用量累加完再看闸门：这一轮的花费要算进去，否则永远差一轮才触发。
      checkBudget();
      return;
    }
    if (event.type === "tool_execution_start") {
      const args = (event.args ?? {}) as Record<string, unknown>;
      const raw = args.path ?? args.pattern ?? args.query ?? args.command;
      const call: SubagentToolCallView = {
        id: event.toolCallId,
        name: event.toolName,
        status: "running",
        startedAt: Date.now(),
        endedAt: null,
        ...(typeof raw === "string" ? { detail: raw.slice(0, 500) } : {}),
      };
      toolCalls.push(call);
      emit({ type: "tool", call: { ...call } });
      return;
    }
    if (event.type === "tool_execution_end") {
      const call = toolCalls.find((item) => item.id === event.toolCallId);
      if (call) {
        call.status = event.isError ? "error" : "ok";
        call.endedAt = Date.now();
        emit({ type: "tool", call: { ...call } });
      }
    }
  });

  emit({ type: "ready", pid: process.pid });

  try {
    await session.prompt(workerPrompt(config));
    const verification = checkSubagentVerification({ output, toolCalls });
    if (overBudget) {
      // 预算撞墙不是「做完但没验证」，是没做完：ok=false 让 loop 用换脑/拆分处理。
      emit({
        type: "finished",
        ok: false,
        output: overBudgetReport({
          usedTokens: session.getContextUsage()?.tokens ?? budgetTokens,
          budgetTokens,
          lastOutput: output,
        }),
        toolCalls,
        verification,
        filesChanged: changedFiles(config.cwd),
        usage,
        error: "context-budget-exhausted",
      });
      return;
    }
    emit({
      type: "finished",
      ok: true,
      output,
      toolCalls,
      verification,
      filesChanged: changedFiles(config.cwd),
      usage,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    emit({
      type: "finished",
      ok: false,
      output,
      toolCalls,
      verification: checkSubagentVerification({ output, toolCalls }),
      filesChanged: changedFiles(config.cwd),
      usage,
      error: message,
    });
  } finally {
    boardClient.rejectAll("worker finished before the board replied");
    try {
      session.dispose();
    } catch {
      // best effort
    }
  }
}

if (process.env.PIFORGE_ORCHESTRATOR_CONFIG_PATH) {
  // Keep agent libraries from corrupting the JSON-lines stdout channel.
  console.log = (...args: unknown[]) => console.error(...args);
  console.info = (...args: unknown[]) => console.error(...args);
  void main().then(
    () => process.exit(0),
    (error: unknown) => {
      emit({ type: "error", message: error instanceof Error ? error.message : String(error) });
      process.exit(1);
    },
  );
}
