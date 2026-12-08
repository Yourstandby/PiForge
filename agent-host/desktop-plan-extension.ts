/**
 * Inline pi extension: `plan` 工具 —— 结构化计划进度。
 *
 * 模型自己维护步骤状态（全量 steps 一次列计划，之后只发增量 update），
 * 前端把最后一次调用渲染成输入框上方的进度卡片（`lib/plan-progress.ts`）。
 * 工具返回值只有一个 `ok`：状态已经在参数里，回显它纯属白烧 token。
 *
 * 设置项 `planProgressEnabled === false` 时**整个扩展不注册**：既不声明工具
 * （省一整套 schema），也不注入提示词。改动从新会话起生效。
 */
import { Type } from "typebox";
import type {
  ExtensionAPI,
  ExtensionFactory,
  InlineExtension,
} from "./sdk-adapter.ts";
import {
  PLAN_MAX_STEPS,
  PLAN_TOOL_NAME,
  applyPlanCall,
  readPlanSteps,
  readPlanUpdate,
  type PlanProgress,
} from "../lib/plan-progress.ts";
import { needsPlanEvent, planEventRefs } from "../lib/collab/plan-events.ts";
import { getCollabBoard } from "./collab-board.ts";
import { resolveBoardScope } from "./board-scope.ts";
import { getAgentDir } from "./agent-dir.ts";

/** 与输出风格同一注入机制（promptGuidelines 是提示词的稳定尾段，前缀缓存不抖）。 */
export const PLAN_PROGRESS_GUIDELINES: readonly string[] = [
  "## 计划进度（plan 工具）",
  "- 接到需要多步完成的任务时，先调一次 `plan` 传全量 steps：3–7 步，动词开头的短句（≤16 字），不写文件路径与行号。",
  "- 之后只用 `update: {index, status}` 推进：开始做某步设 active，做完立刻设 done；不要重传全量 steps。",
  "- 只在状态真的变化时调用；步骤增删或顺序变了才重传全量 steps。全部 done 后停止调用。",
  "- 计划中途变了（需求变了、发现不该这么做、有步骤不再需要）必须显式收尾：把不再做的步骤设 dropped，并在回复里用一句话说明为什么放弃、还剩什么没做。不许直接不提。",
  "- 轮次结束前自查：清单里还有 pending / active 却不打算继续做时，先标 dropped；留着不收尾，界面会一直显示「未完成」。",
  "- plan 只维护界面进度，不替代正式回复；返回值只有 ok，不要复述它。",
];

const StepParams = Type.Object({
  title: Type.String({
    description: "步骤短标题：动词开头，≤16 字，不带文件路径 / 行号",
  }),
  status: Type.Optional(
    Type.String({
      description: "pending | active | done | dropped（放弃的步骤用 dropped，缺省 pending）",
    })
  ),
});

const PlanParams = Type.Object({
  steps: Type.Optional(
    Type.Array(StepParams, {
      description: `完整步骤列表（全量，1–${PLAN_MAX_STEPS} 条）。首次调用必传；步骤增删或顺序变了再传全量`,
    })
  ),
  update: Type.Optional(
    Type.Object(
      {
        index: Type.Number({ description: "步骤下标，从 0 开始" }),
        status: Type.String({ description: "done | active | pending | dropped" }),
      },
      { description: "增量推进：只改某一步的状态，比重传全量省 token" }
    )
  ),
});

function result(text: string, details: Record<string, unknown> = {}) {
  return { content: [{ type: "text" as const, text }], details };
}

export type DesktopPlanExtensionOptions = {
  /** 关掉时整个扩展不注册（工具 schema + 提示词都不出现）。 */
  enabled?: () => boolean;
};

/** 每个会话最后一份计划：只用来判「状态有没有迁移」，不是第二份状态存储。 */
const lastPlanBySession = new Map<string, PlanProgress | null>();
/** 与 board-scope 的 MAX_SCOPES 同一量级：会话再多也不会把内存拖住。 */
const MAX_TRACKED_SESSIONS = 512;

export interface PlanToolContext {
  sessionManager?: { getSessionId?: () => string };
  cwd?: string;
}

/** 测试钩子。 */
export function resetPlanEventsForTest(): void {
  lastPlanBySession.clear();
}

/**
 * 计划只把**两个时刻**写进黑板：开始与全部收尾（见 lib/collab/plan-events.ts）。
 *
 * 写盘失败一律吞掉：计划的真正载体是消息流，黑板是给兄弟 agent 的广播；
 * 广播失败不该让「列个计划」这个动作本身失败。
 */
function recordPlanEvent(ctx: PlanToolContext | undefined, args: Record<string, unknown>): void {
  try {
    const sessionId = ctx?.sessionManager?.getSessionId?.();
    if (!sessionId) return;
    const previous = lastPlanBySession.get(sessionId) ?? null;
    const next = applyPlanCall(previous, args);
    if (!next) return;
    lastPlanBySession.delete(sessionId);
    lastPlanBySession.set(sessionId, next);
    while (lastPlanBySession.size > MAX_TRACKED_SESSIONS) {
      const oldest = lastPlanBySession.keys().next();
      if (oldest.done) break;
      lastPlanBySession.delete(oldest.value);
    }
    const kind = needsPlanEvent(previous, next);
    if (!kind) return;
    const scope = resolveBoardScope(sessionId);
    const board = getCollabBoard(getAgentDir(), scope.board);
    const remaining = next.done + next.dropped;
    const text =
      kind === "open"
        ? "计划 " + next.total + " 步：" + next.steps.map((step) => step.title).join(" → ")
        : "计划收尾：完成 " + next.done + " / 放弃 " + next.dropped + " / 共 " + next.total;
    const summary = kind === "open" ? "计划 " + next.total + " 步已列出" : "计划已收尾 " + remaining + "/" + next.total;
    board.post({
      author: { id: sessionId, name: scope.name, role: scope.role },
      kind: "task",
      text,
      summary,
      refs: planEventRefs(kind, next.total),
    });
  } catch {
    /* 黑板不可用不该让 plan 工具失败。 */
  }
}

export function createDesktopPlanFactory(
  options?: DesktopPlanExtensionOptions
): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    if (options?.enabled && !options.enabled()) return;

    pi.on("before_agent_start", (event) => {
      const promptOptions = event.systemPromptOptions;
      const existing = promptOptions.promptGuidelines ?? [];
      const missing = PLAN_PROGRESS_GUIDELINES.filter(
        (line) => !existing.includes(line)
      );
      if (missing.length === 0) return;
      promptOptions.promptGuidelines = [...existing, ...missing];
    });

    pi.registerTool({
      name: PLAN_TOOL_NAME,
      label: "Plan",
      description:
        "维护当前任务的计划进度清单：先传全量 steps 列计划，之后用 update 增量推进某一步的状态。" +
        "用户界面会把最后一次调用渲染成输入框上方的进度卡片。",
      promptSnippet: "Maintain the task plan checklist shown above the composer",
      parameters: PlanParams,
      async execute(_toolCallId: string, params: unknown, _signal?: unknown, _onUpdate?: unknown, ctx?: PlanToolContext) {
        const args = params && typeof params === "object" ? (params as Record<string, unknown>) : {};
        const steps = readPlanSteps(args.steps);
        const update = readPlanUpdate(args.update);
        if (!steps && !update) {
          return result(
            "需要 steps（全量步骤列表）或 update（{index,status}）之一。首次调用传 steps。",
            { error: "invalid_plan" }
          );
        }
        recordPlanEvent(ctx, args);
        return result("ok");
      },
    });
  };
}

export function desktopPlanInlineExtension(
  options?: DesktopPlanExtensionOptions
): InlineExtension {
  return {
    name: "desktop-plan",
    factory: createDesktopPlanFactory(options),
  };
}
