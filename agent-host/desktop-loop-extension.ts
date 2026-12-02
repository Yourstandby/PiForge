/**
 * Inline pi extension: loop_run —— 自动 loop 的启动入口。
 *
 * 这是整条自动 loop 链上唯一面向模型的门：计划、调度、派活、验收、合流都已在
 * project-plan / loop-tick / loop-driver / loop-runtime 里实现，缺的只是「怎么开始」。
 *
 * 默认 dryRun：只跑调度、不派活、不写盘。一个能自动改几十个文件的开关，默认值必须
 * 是「什么都别动」。要看它打算干什么，先 dryRun 看一遍 trace。
 *
 * 上下文成本：工具声明是每轮重复付的钱（见 tool-stubs.ts）。所以这里只加**一个**
 * 工具、参数压到 4 个可选字段、说明写死常量（前缀缓存不抖）。工具数超过存根阈值
 * 后它只进名字目录，约 15 tokens。
 */
import { Type } from "typebox";
import type { ExtensionAPI, ExtensionFactory, InlineExtension } from "./sdk-adapter.ts";
import { loadProjectPlan } from "./project-plan.ts";
import { runFakeLoop, summarizePlan as summarizePlanCounts, type FakeLoopResult } from "./loop-tick.ts";
import { runLoop, type LoopRunResult } from "./loop-driver.ts";
import { createIntegrationVerify, createOrchestratorDispatch } from "./loop-runtime.ts";
import { formatPreflight, preflightPlan } from "./plan-preflight.ts";
import { writePlanBundle, type PlanCreateInput } from "./plan-create.ts";

export const PLAN_CREATE_TOOL_NAME = "plan_create";

export const LOOP_RUN_TOOL_NAME = "loop_run";

/** 与输出风格同一注入机制（promptGuidelines 是提示词稳定尾段，前缀缓存不抖）。 */
export const LOOP_GUIDELINES: readonly string[] = [
  "## 自动 loop（loop_run 工具）",
  "- 只有在用户明确要求「自动跑完整个项目」时才用；默认先 dryRun: true 看一眼调度 trace。",
  "- 真跑（dryRun: false）会起真 worker 改文件，并合流到 integration/<projectId> 分支——不碰当前分支。",
  "- 停下来只有四种正当理由：complete / stalled / budget-exhausted / integration-verify-failed；后三种都要人接手。",
  "- 不要用它替代普通对话式协作：三五个文件的活直接干，比开 loop 快。",
];

const LoopParams = Type.Object({
  dryRun: Type.Optional(
    Type.Boolean({
      description: "默认 true：只跑调度看 trace，不派活不写盘。真跑才传 false",
    }),
  ),
  maxTicks: Type.Optional(Type.Number({ description: "最多跑几个 tick（默认 dryRun 200 / 真跑 100）" })),
  maxParallel: Type.Optional(Type.Number({ description: "每 tick 最多派几个任务（默认 3）" })),
  splitEnabled: Type.Optional(
    Type.Boolean({ description: "blocked 任务是否允许自动拆一次（默认 true）" }),
  ),
});

const PlanTaskParams = Type.Object({
  taskId: Type.String({ description: "短 id（字母数字与 -_，最长 64）" }),
  brief: Type.String({ description: "自包含派活说明：改哪些文件、验收标准。worker 看不到这段对话" }),
  paths: Type.Array(Type.String(), { description: "这个任务声明拥有的路径（目录或文件）" }),
  verify: Type.Array(Type.String(), {
    description: "机器验收命令，必须在白名单内（node --test / npx tsc --noEmit / npm run verify -- --changed 等）",
  }),
  dependsOn: Type.Optional(Type.Array(Type.String(), { description: "必须先完成的任务 id" })),
});

const PlanCreateParams = Type.Object({
  projectId: Type.String({ description: "项目 id，也决定 integration 分支名 integration/<projectId>" }),
  requirement: Type.String({ description: "需求原文：写验收标准，不写实现方案" }),
  tasks: Type.Array(PlanTaskParams, { description: "拆出来的任务，至少一个" }),
  integrationVerify: Type.Optional(
    Type.Array(Type.String(), {
      description: "全部任务 verified 后跑一次的全量命令（唯一允许 npm run verify -- --full 的地方）",
    }),
  ),
  tokenCap: Type.Optional(Type.Number({ description: "整个项目的 token 硬顶" })),
  usdCap: Type.Optional(Type.Number({ description: "整个项目的美元硬顶，0 = 不设" })),
  overwrite: Type.Optional(
    Type.Boolean({ description: "确认覆盖已有计划才传 true。默认拒绝，避免抹掉正在跑的计划" }),
  ),
});

export interface LoopRunSummary {
  outcome: string;
  detail: string;
  ticks: number;
  verified: number;
  total: number;
  blocked: number;
  tokens: number;
  trace: string[];
}

/** 把两种 loop 结果压成同一份摘要 —— 纯函数，好测也好回显。 */
export function summarizeLoopResult(
  result: FakeLoopResult | LoopRunResult,
  traceLimit = 20,
): LoopRunSummary {
  const plan = result.plan;
  // 真跑的结果自带 driver 算好的 summary（含 token/美元）；dryRun 没有，现场算。
  const counts =
    "summary" in result
      ? result.summary
      : plan
        ? summarizePlanCounts(plan)
        : { total: 0, verified: 0, blocked: 0, tokens: 0 };
  const trace =
    "trace" in result
      ? result.trace.slice(-traceLimit).map((entry) => "#" + entry.tick + " " + entry.decision + " " + entry.detail)
      : result.events
          .slice(-traceLimit)
          .map((event) => event.type + ("taskId" in event ? " " + String(event.taskId) : ""));
  return {
    outcome: result.outcome,
    detail: "detail" in result ? result.detail : "dryRun：" + result.ticks + " 个 tick",
    ticks: result.ticks,
    verified: counts.verified,
    total: counts.total,
    blocked: counts.blocked,
    tokens: counts.tokens,
    trace,
  };
}

export interface DesktopLoopOptions {
  /** 设置项关掉时整个扩展不注册：既不声明工具也不注入提示词。 */
  isEnabled?: () => boolean;
}

function textOf(value: string) {
  return [{ type: "text" as const, text: value }];
}

export function createDesktopLoopFactory(options?: DesktopLoopOptions): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    if (options?.isEnabled && !options.isEnabled()) return;

    pi.on("before_agent_start", (event) => {
      const existing = event.systemPromptOptions.promptGuidelines ?? [];
      const missing = LOOP_GUIDELINES.filter((line) => !existing.includes(line));
      if (missing.length === 0) return;
      event.systemPromptOptions.promptGuidelines = [...existing, ...missing];
    });

    pi.registerTool({
      name: LOOP_RUN_TOOL_NAME,
      label: "自动 loop",
      description:
        "把 .pi/project.json 里的计划自动跑到底：按 tick 派活、机器验收、失败重派、合流到 integration 分支。默认 dryRun 只看调度。",
      parameters: LoopParams,
      defaultActive: false,
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const loaded = loadProjectPlan(ctx.cwd);
        if (!loaded) {
          return {
            content: textOf("没有 .pi/project.json：先写计划再开 loop。"),
            details: { kind: "loop", ok: false, error: "E_NO_PLAN" },
          };
        }
        if (!loaded.ok) {
          const why = loaded.errors.map((error) => "[" + error.code + "] " + error.message).join("；");
          return {
            content: textOf("计划不可用：" + why),
            details: { kind: "loop", ok: false, error: "E_PLAN_INVALID" },
          };
        }

        const plan = loaded.plan;

        // 开跑之前先把"这份计划根本跑不起来"的理由一次性说清。少了这一步，一份缺契约
        // 的计划会被 tick 一个个发现，最后表现为一个不痛不痒的 stalled。
        const preflight = preflightPlan(plan, { cwd: ctx.cwd });
        if (!preflight.ok) {
          return {
            content: textOf(formatPreflight(preflight)),
            details: { kind: "loop", ok: false, error: "E_PREFLIGHT", preflight },
          };
        }

        const dispatchOptions = {
          cwd: ctx.cwd,
          parentSessionId: ctx.sessionManager.getSessionId(),
          projectId: plan.projectId,
        };

        if (params.dryRun !== false) {
          // 零副作用：不派活、不验收、不写盘。只回答「它打算怎么干」。
          const result = await runFakeLoop({
            plan,
            verifyPass: () => true,
            split: () => null,
            maxTicks: params.maxTicks ?? 200,
            ...(params.maxParallel === undefined ? {} : { maxParallel: params.maxParallel }),
          });
          const summary = summarizeLoopResult(result);
          return {
            content: textOf(
              [
                "dryRun（0 副作用）：" + summary.outcome + "，" + summary.ticks + " 个 tick",
                summary.verified + "/" + summary.total + " verified，blocked " + summary.blocked,
                ...(preflight.issues.length > 0 ? [formatPreflight(preflight)] : []),
                ...summary.trace,
              ].join("\n"),
            ),
            details: { kind: "loop", ok: true, ...summary },
          };
        }

        const result = await runLoop({
          cwd: ctx.cwd,
          dispatch: createOrchestratorDispatch(dispatchOptions),
          integrationVerify: createIntegrationVerify(dispatchOptions),
          ...(params.maxTicks === undefined ? {} : { maxTicks: params.maxTicks }),
          ...(params.maxParallel === undefined ? {} : { maxParallel: params.maxParallel }),
          ...(params.splitEnabled === undefined ? {} : { splitEnabled: params.splitEnabled }),
        });
        const summary = summarizeLoopResult(result);
        return {
          content: textOf(
            [
              "loop 结束：" + summary.outcome,
              summary.detail,
              summary.verified + "/" + summary.total + " verified，blocked " + summary.blocked + "，tokens " + summary.tokens,
            ].join("\n"),
          ),
          details: { kind: "loop", ok: result.outcome === "complete", ...summary },
        };
      },
    });

    pi.registerTool({
      name: PLAN_CREATE_TOOL_NAME,
      label: "生成计划",
      description:
        "把一次需求拆解落成 .pi/project.json 与每个任务的 contract.json。会先做结构、白名单、并发路径冲突校验，全过才写盘。",
      parameters: PlanCreateParams,
      defaultActive: false,
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const input: PlanCreateInput = {
          projectId: params.projectId,
          requirement: params.requirement,
          tasks: params.tasks.map((task) => ({
            taskId: task.taskId,
            brief: task.brief,
            paths: task.paths,
            verify: task.verify,
            ...(task.dependsOn ? { dependsOn: task.dependsOn } : {}),
          })),
          ...(params.integrationVerify ? { integrationVerify: params.integrationVerify } : {}),
          ...(params.tokenCap === undefined ? {} : { tokenCap: params.tokenCap }),
          ...(params.usdCap === undefined ? {} : { usdCap: params.usdCap }),
        };

        const written = writePlanBundle(ctx.cwd, input, params.overwrite === true ? { overwrite: true } : {});
        if (!written.ok) {
          const lines = ["计划没有写入："];
          for (const item of written.issues) lines.push("- [" + item.code + "] " + item.message);
          return {
            content: textOf(lines.join("\n")),
            details: { kind: "plan-create", ok: false, issues: written.issues },
          };
        }

        // 刚写完立刻预检一遍：落盘成功不等于这份计划跑得起来。
        const loaded = loadProjectPlan(ctx.cwd);
        const preflight = loaded?.ok ? preflightPlan(loaded.plan, { cwd: ctx.cwd }) : null;
        const lines = ["计划已写入 " + written.written.length + " 个文件（project.json + 每任务契约）"];
        for (const file of written.written) lines.push("- " + file);
        if (preflight) {
          lines.push(
            preflight.ok
              ? "预检通过：" + preflight.readyCount + "/" + preflight.openCount + " 个任务可派"
              : formatPreflight(preflight),
          );
        }
        return {
          content: textOf(lines.join("\n")),
          details: { kind: "plan-create", ok: true, written: written.written, preflight },
        };
      },
    });
  };
}

export function desktopLoopInlineExtension(options?: DesktopLoopOptions): InlineExtension {
  return { name: "desktop-loop", factory: createDesktopLoopFactory(options) };
}
