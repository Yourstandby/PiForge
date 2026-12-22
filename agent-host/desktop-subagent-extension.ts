/**
 * Inline pi extension: `spawn_agent`.
 *
 * Lets the main agent delegate a self-contained research task to an isolated
 * sub-agent. The child has its own context and read-only tools; its final
 * report comes back as this tool's result. Everything runs in the Agent Host.
 */
import { Type } from "typebox";
import { registerDomainAction } from "./domain-tools.ts";
import type { ThinkingLevel } from "./sdk-adapter.ts";
import type {
  ExtensionAPI,
  ExtensionFactory,
  InlineExtension,
} from "./sdk-adapter.ts";
import type { Model } from "./sdk-adapter.ts";
import { SPAWN_AGENT_TOOL_NAME } from "./aux-tool-names.ts";
import { SubagentError, spawnSubagent } from "./subagents.ts";
import { capabilitiesForAgent, parseBoardCapabilities } from "./board-capabilities.ts";
import { getCollabBoard } from "./collab-board.ts";
import { BOARD_MAX_ENTRIES } from "../contract/domains/board.ts";
import { getAgentDir } from "./sdk-adapter.ts";
import { ToolGrantError } from "./tool-grants.ts";

export { SPAWN_AGENT_TOOL_NAME };

const SpawnAgentParams = Type.Object({
  name: Type.String({
    description: "Short human-readable name for the sub-agent, shown in the Agents panel (e.g. \"auth-reviewer\").",
  }),
  taskPrompt: Type.String({
    description:
      "Complete, self-contained instructions. The sub-agent cannot see the parent conversation, so include paths, goals, and what the final report must contain.",
  }),
  tools: Type.Optional(
    Type.Array(Type.String(), {
      description:
        "Extra tools the child must be able to use (e.g. [\"bash\"]). The child already inherits your active tools plus bash/read/write/edit, so only list what you need additionally. Recursion/UI tools are never granted.",
    }),
  ),
  isolate: Type.Optional(
    Type.Union([Type.Literal("worktree"), Type.Literal("shared")], {
      description:
        "Where the child works. worktree (default when the child can write files) = private git worktree, edits come back as a diff. shared = the parent's tree — only for read-only research, parallel writers collide there.",
    }),
  ),
  // ---- 上下文预算（显式优先；不给就按计划自动估，见 subagent-budget.ts）----
  planSteps: Type.Optional(
    Type.Number({
      description:
        "How many steps your plan has for this task. Used to pick the context budget when you do not pass contextTokens: more steps/files → bigger window. Omit if unknown.",
    }),
  ),
  scopeFiles: Type.Optional(
    Type.Number({
      description:
        "Roughly how many files this task will read or edit. Used with planSteps to size the child's context window.",
    }),
  ),
  taskKind: Type.Optional(
    Type.Union([Type.Literal("impl"), Type.Literal("diff"), Type.Literal("sweep")], {
      description:
        "Task shape: impl (default) | diff (reviewing a large change) | sweep (repo-wide scan). diff/sweep get a bigger window and more turns.",
    }),
  ),
  requestSeq: Type.Optional(
    Type.Number({
      description:
        "When this spawn answers a `request:people` entry on the board, pass that entry's seq. The host then uses the entry's `budget:` as the child's context budget (an explicit contextTokens still wins).",
    }),
  ),
  contextTokens: Type.Optional(
    Type.Number({
      description:
        "Explicit context budget for the child, in tokens. Highest priority — pass it when you know the task must hold large files in view.",
    }),
  ),
  maxTurns: Type.Optional(
    Type.Number({
      description:
        "Hard cap on the child's assistant turns. Omit to let planSteps/scopeFiles/taskKind pick the tier (probe 6 / normal 12 / heavy 20 / sweep 30).",
    }),
  ),
  keepWorktree: Type.Optional(
    Type.Boolean({
      description:
        "Keep the child's git worktree after it finishes instead of reclaiming it. The report then carries '[worktree kept at <path>]' — pass that path as reuseWorktree to the follow-up spawn so it continues on the same tree instead of you applying a diff.",
    }),
  ),
  reuseWorktree: Type.Optional(
    Type.String({
      description:
        "Absolute path of a worktree kept by a previous spawn. The child works directly in it, so yesterday's edits are already there — do not apply the earlier patch on top.",
    }),
  ),
});

function summaryOfTask(task: string): string {
  const clean = task.replace(/\s+/g, " ").trim();
  return clean.length > 120 ? `${clean.slice(0, 117)}…` : clean;
}

export function createDesktopSubagentFactory(): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    registerDomainAction(pi, "fleet", "spawn", {
      name: SPAWN_AGENT_TOOL_NAME,
      label: "Spawn Sub-agent",
      description:
        "Delegate one independent task to a sub-agent with its own context. " +
        "The sub-agent inherits your active tools (bash/read/write/edit) and runs in its own git worktree, " +
        "so its edits come back as a diff you apply yourself; it can never spawn further agents. " +
        "Its concise report comes back as this tool's result. Spawn several in one turn for independent areas; " +
        "do not use it for work you can finish with one or two tool calls.",
      promptSnippet: "Delegate an independent task to a sub-agent in its own worktree",
      promptGuidelines: [
        "Write each taskPrompt as a standalone brief: the sub-agent does not see the main conversation.",
        "Use spawn_agent for parallel, independent investigations or self-contained fixes; keep the number small (2–4).",
        "Multi-file refactors that must be verified end-to-end belong to an orchestrator worker (own worktree + mergeable branch), not to sub-agents.",
        "Long follow-up work belongs to a persistent fleet agent (herdr_spawn) that can be resumed; spawn_agent is one-shot.",
        "After the sub-agents return, synthesise their reports yourself; do not delegate the final answer.",
      ],
      parameters: SpawnAgentParams,
      defaultActive: false,
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const task = params.taskPrompt?.trim() ?? "";
        /**
         * 黑板上的授权 → 子 Agent 的能力表。
         *
         * 读失败只当作"没有额外授权"：黑板不存在是常态（没用过协作的会话），
         * 为此把整个派活拒掉，等于让"没有黑板"变成一种错误状态。
         */
        const sessionId = ctx.sessionManager.getSessionId();
        let grantedCapabilities: ReturnType<typeof capabilitiesForAgent> = [];
        try {
          const board = getCollabBoard(getAgentDir(), sessionId);
          /* 取全量快照：授权是"当前状态"，只取最近 20 条会读到半截状态。
             BOARD_MAX_ENTRIES 是内存上限，够用且不碰磁盘全量。 */
          const page = board.read({ since: 0, limit: BOARD_MAX_ENTRIES });
          const parsed = parseBoardCapabilities(page.entries);
          grantedCapabilities = capabilitiesForAgent(parsed, params.name);
        } catch {
          grantedCapabilities = [];
        }
        try {
          const result = await spawnSubagent({
            name: params.name,
            task,
            cwd: ctx.cwd,
            parentSessionId: ctx.sessionManager.getSessionId(),
            ...(params.tools && params.tools.length > 0 ? { tools: [...params.tools] } : {}),
            ...(grantedCapabilities.length > 0 ? { grantedCapabilities } : {}),
            ...(params.isolate ? { isolate: params.isolate } : {}),
            ...(params.requestSeq ? { requestSeq: params.requestSeq } : {}),
            ...(params.contextTokens ? { contextBudgetTokens: params.contextTokens } : {}),
            ...(params.maxTurns ? { maxTurns: params.maxTurns } : {}),
            ...(params.keepWorktree ? { keepWorktree: true } : {}),
            ...(params.reuseWorktree ? { reuseWorktree: params.reuseWorktree } : {}),
            ...(params.planSteps || params.scopeFiles || params.taskKind
              ? {
                  plan: {
                    ...(params.planSteps ? { steps: params.planSteps } : {}),
                    ...(params.scopeFiles ? { files: params.scopeFiles } : {}),
                    ...(params.taskKind ? { kind: params.taskKind } : {}),
                  },
                }
              : {}),
            parentActiveTools: pi.getActiveTools(),
            availableTools: pi.getAllTools().map((tool) => tool.name),
            ...(ctx.model ? { model: ctx.model as Model<string> } : {}),
            ...(ctx.thinkingLevel ? { thinkingLevel: ctx.thinkingLevel as ThinkingLevel } : {}),
            ...(signal ? { signal } : {}),
          });
          return {
            content: [{ type: "text" as const, text: result.text }],
            details: {
              kind: "subagent",
              ok: result.ok,
              id: result.agent.id,
              name: result.agent.name,
              status: result.agent.status,
              durationMs: result.agent.durationMs,
              task: summaryOfTask(task),
              toolCalls: result.agent.toolCalls.length,
              verified: result.agent.verification?.verified ?? false,
              ...(result.agent.verification?.reason
                ? { verificationReason: result.agent.verification.reason }
                : {}),
              ...(result.error ? { error: result.error } : {}),
            },
          };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return {
            content: [
              {
                type: "text" as const,
                text: error instanceof ToolGrantError
                  ? message
                  : error instanceof SubagentError
                    ? `Could not start a sub-agent: ${message}`
                    : `Sub-agent failed to start: ${message}`,
              },
            ],
            details: {
              kind: "subagent",
              ok: false,
              name: params.name,
              status: "failed",
              task: summaryOfTask(task),
              error: message,
            },
          };
        }
      },
    });
  };
}

export function desktopSubagentInlineExtension(): InlineExtension {
  return {
    name: "desktop-subagents",
    factory: createDesktopSubagentFactory(),
  };
}
