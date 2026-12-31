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
import { getAgentDir } from "./sdk-adapter.ts";
import type { ExtensionAPI, ExtensionFactory, InlineExtension } from "./sdk-adapter.ts";
import { loadProjectPlan, totalRetries } from "./project-plan.ts";
import { decideLoopTask } from "./loop-decide.ts";
import { runHooks, hookPointForEvent } from "./loop-hooks.ts";
import { ensureOpenIteration, finishIteration, startIteration } from "./loop-iteration.ts";
import { classifyLoopIntent, renderIntent } from "./loop-intent.ts";
import { getCollabBoard } from "./collab-board.ts";
import { resolveBoardScope } from "./board-scope.ts";
import { loopEventToBoard } from "./loop-board.ts";
import { runFakeLoop, summarizePlan as summarizePlanCounts, type FakeLoopResult } from "./loop-tick.ts";
import { runLoop, type LoopRunResult } from "./loop-driver.ts";
import { createIntegrationVerify, createOrchestratorDispatch } from "./loop-runtime.ts";
import { formatPreflight, preflightPlan } from "./plan-preflight.ts";
import { writePlanBundle, type PlanCreateInput } from "./plan-create.ts";

import {
  ITERATION_START_TOOL_NAME,
  LOOP_APPROVE_TOOL_NAME,
  LOOP_NEXT_TOOL_NAME,
  LOOP_REJECT_TOOL_NAME,
  LOOP_RUN_TOOL_NAME,
  PLAN_CREATE_TOOL_NAME,
} from "./aux-tool-names.ts";

export {
  ITERATION_START_TOOL_NAME,
  LOOP_APPROVE_TOOL_NAME,
  LOOP_NEXT_TOOL_NAME,
  LOOP_REJECT_TOOL_NAME,
  LOOP_RUN_TOOL_NAME,
  PLAN_CREATE_TOOL_NAME,
};

/** 与输出风格同一注入机制（promptGuidelines 是提示词稳定尾段，前缀缓存不抖）。 */
export const LOOP_GUIDELINES: readonly string[] = [
  "## 自动 loop（loop_run 工具）",
  "- 只有在用户明确要求「自动跑完整个项目」时才用；默认先 dryRun: true 看一眼调度 trace。",
  "- 真跑（dryRun: false）会起真 worker 改文件，并合流到 integration/<projectId> 分支——不碰当前分支。",
  "- 停下来只有五种正当理由：complete / awaiting-approval / stalled / budget-exhausted / integration-verify-failed。",
  "- awaiting-approval = 有任务等人看产物：用 loop_approve 批准，或 loop_reject 带上要改什么（然后重跑 loop_run 续上）。",
  "- 不要用它替代普通对话式协作：三五个文件的活直接干，比开 loop 快。",
  "- 一轮跑完要接着做新需求：先 loop_next 判断这句属于「继续修」还是「开新迭代」，再调 iteration_start（会归档上一轮的计划和契约）。",
  "- .pi/hooks.json 里配的命令会在 loop.start / task.dispatch / task.verified / task.blocked / loop.stop 执行；默认不阻塞，坏了只记录。",
];

const IterationStartParams = Type.Object({
  requirement: Type.String({ description: "这一轮要做什么（写进迭代账本，给下一轮看）" }),
  inheritance: Type.Optional(
    Type.Union([Type.Literal("partial"), Type.Literal("full"), Type.Literal("none")], {
      description: "partial（默认）只继承事实；full 在上一轮成果上继续；none 不继承",
    }),
  ),
});

const LoopNextParams = Type.Object({
  text: Type.String({ description: "人刚刚说的话" }),
});

const ApprovalParams = Type.Object({
  taskId: Type.String({ description: "挂起等待批复的任务 id" }),
  feedback: Type.Optional(Type.String({ description: "打回时必须写：要改什么（会进反馈账本）" })),
});

/**
 * 批复 → 计划状态迁移。
 * 批准 = 人代替机器做最后一道验收（markVerified），打回 = 重新武装 + 意见进账本。
 * 两条路都必须先清掉待批请求，否则下一次 tick 又会在同一道门停下。
 */
function decideAndApply(
  cwd: string,
  taskId: string,
  decision: "approve" | "reject",
  feedback?: string,
): { content: { type: "text"; text: string }[]; details: Record<string, unknown> } {
  const decided = decideLoopTask(cwd, { taskId, decision, ...(feedback ? { feedback } : {}) });
  if (!decided.ok) {
    return { content: textOf(decided.reason), details: { kind: "loop-approve", ok: false, error: decided.code } };
  }
  return {
    content: textOf(decided.text),
    details: { kind: "loop-approve", ok: true, taskId, decision, wasPending: decided.wasPending },
  };
}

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
  reserveTokens: Type.Optional(Type.Number({ description: "事前熔断余量：已用+余量 >= tokenCap 就停派（默认 0）" })),
  reserveUsd: Type.Optional(Type.Number({ description: "美元熔断余量（默认 0）" })),
  timeBudgetMs: Type.Optional(Type.Number({ description: "本轮时长上限毫秒，到点停派（默认不设）" })),
  failureContextLimit: Type.Optional(Type.Number({ description: "重派最多带几条失败原文（默认 1）" })),
  routerEnabled: Type.Optional(Type.Boolean({ description: "自适应路由开关（默认关，攒够样本再开）" })),
  tier: Type.Optional(
    Type.Union([Type.Literal("default"), Type.Literal("complex")], {
      description: "档位：complex 由宿主强制放宽预算（tokenCap 5M + quality_first），不靠 prompt 自觉",
    }),
  ),
});

export interface LoopTuning {
  reserveTokens?: number;
  reserveUsd?: number;
  timeBudgetMs?: number;
  failureContextLimit?: number;
  routerEnabled?: boolean;
  preference?: "balanced" | "cost_saver" | "quality_first" | "fastest";
  tokenCap?: number;
  tier?: "default" | "complex";
}

/** 复杂档由宿主强制注入的参数（不依赖 prompt 自觉）。 */
export const COMPLEX_TIER_TUNING = { preference: "quality_first" as const, tokenCap: 5_000_000 };

/** 把 loop 工具参数里和预算/路由相关的旋钮折算成 runLoop deps 字段；没传的不出现。 */
export function loopTuningFromParams(params: LoopTuning): LoopTuning {
  if (params.tier === "complex") {
    return {
      ...(params.reserveTokens === undefined ? {} : { reserveTokens: params.reserveTokens }),
      ...(params.reserveUsd === undefined ? {} : { reserveUsd: params.reserveUsd }),
      ...(params.timeBudgetMs === undefined ? {} : { timeBudgetMs: params.timeBudgetMs }),
      ...(params.failureContextLimit === undefined ? {} : { failureContextLimit: params.failureContextLimit }),
      ...(params.routerEnabled === undefined ? {} : { routerEnabled: params.routerEnabled }),
      preference: COMPLEX_TIER_TUNING.preference,
      tokenCap: COMPLEX_TIER_TUNING.tokenCap,
    };
  }
  return {
    ...(params.reserveTokens === undefined ? {} : { reserveTokens: params.reserveTokens }),
    ...(params.reserveUsd === undefined ? {} : { reserveUsd: params.reserveUsd }),
    ...(params.timeBudgetMs === undefined ? {} : { timeBudgetMs: params.timeBudgetMs }),
    ...(params.failureContextLimit === undefined ? {} : { failureContextLimit: params.failureContextLimit }),
    ...(params.routerEnabled === undefined ? {} : { routerEnabled: params.routerEnabled }),
  };
}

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

        // 真跑之前先保证账本里有这一轮：没走 iteration_start 也要能读出"正在跑"。
        ensureOpenIteration(ctx.cwd, plan.requirement);

        // 阶段 hook 排队：loop 不等非阻塞 hook，但退出前一定把结果收齐。
        const hookQueue: Array<Promise<unknown>> = [];
        hookQueue.push(runHooks(ctx.cwd, "loop.start", { env: { PI_HOOK_POINT: "loop.start" } }));
        // 事件流同时投到协作黑板：人是在看板上接手 loop 的，不是去翻 JSON。
        const sessionId = ctx.sessionManager.getSessionId();
        const board = getCollabBoard(getAgentDir(), resolveBoardScope(sessionId).board);
        const result = await runLoop({
          cwd: ctx.cwd,
          dispatch: createOrchestratorDispatch(dispatchOptions),
          integrationVerify: createIntegrationVerify(dispatchOptions),
          onEvent: (event) => {
            const line = loopEventToBoard(event);
            if (!line) return;
            try {
              board.post({
                author: { id: "loop", name: "自动 loop", role: "worker" },
                kind: line.kind,
                text: line.text,
                ...(line.refs ? { refs: line.refs } : {}),
              });
            } catch {
              // 黑板只是观测面：写不进去不能反过来影响调度。
            }
            const point = hookPointForEvent(event);
            if (point) {
              hookQueue.push(
                runHooks(ctx.cwd, point, {
                  env: {
                    PI_HOOK_POINT: point,
                    PI_LOOP_EVENT: event.type,
                    ...("taskId" in event && typeof event.taskId === "string" ? { PI_TASK_ID: event.taskId } : {}),
                  },
                }).then((results) => {
                  // hook 失败必须看得见：它不会改变调度，但"通知没发出去"是人的问题。
                  const failed = results.filter((item) => !item.ok);
                  if (failed.length === 0) return;
                  try {
                    board.post({
                      author: { id: "loop", name: "自动 loop", role: "worker" },
                      kind: "note",
                      text: 
                        "hook 失败 " + failed.length + " 条（" + point + "）：" +
                        failed.map((item) => item.command).join("；").slice(0, 300),
                    });
                  } catch {
                    // 黑板写不进去也不该影响任何事。
                  }
                }),
              );
            }
          },
          ...(params.maxTicks === undefined ? {} : { maxTicks: params.maxTicks }),
          ...(params.maxParallel === undefined ? {} : { maxParallel: params.maxParallel }),
          ...(params.splitEnabled === undefined ? {} : { splitEnabled: params.splitEnabled }),
          ...loopTuningFromParams(params),
        });
        await Promise.allSettled(hookQueue);
        // 迭代账本：这一轮怎么结束的、下一轮继承什么，都靠这条记录。
        finishIteration(ctx.cwd, {
          outcome: result.outcome,
          verified: result.summary.verified,
          total: result.summary.total,
          retries: result.plan ? totalRetries(result.plan) : 0,
          tokens: result.summary.tokens,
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
      name: ITERATION_START_TOOL_NAME,
      label: "开新迭代",
      description:
        "归档上一轮的计划与契约到 .pi/iterations/<id>/，记进迭代账本，并按继承方式把上一轮结论写进知识线。之后要重新 plan_create。",
      parameters: IterationStartParams,
      defaultActive: false,
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const started = startIteration(ctx.cwd, {
          requirement: params.requirement,
          ...(params.inheritance ? { inheritance: params.inheritance } : {}),
        });
        if (!started.ok) {
          return {
            content: textOf(started.reason),
            details: { kind: "iteration-start", ok: false, error: started.code },
          };
        }
        return {
          content: textOf(
            [
              "已开迭代 " + started.record.id + "：" + started.record.requirement,
              started.archived.length > 0 ? "已归档：" + started.archived.join(", ") : "（上一轮没有计划可归档）",
              started.inheritedKnowledge > 0
                ? "继承方式 " + started.record.inheritance + "：上一轮结论已写进知识线。"
                : "继承方式 none：知识线不继承。",
              "下一步：plan_create 写这一轮的计划。",
            ].join("\n"),
          ),
          details: { kind: "iteration-start", ok: true, id: started.record.id, archived: started.archived },
        };
      },
    });

    pi.registerTool({
      name: LOOP_NEXT_TOOL_NAME,
      label: "判断下一步",
      description:
        "一轮 loop 跑完后，判断人这句话属于继续修（reopen-task）/ 开新迭代（start-iteration）/ 答疑 / 需要澄清。规则判定，可复现。",
      parameters: LoopNextParams,
      defaultActive: false,
      async execute(_toolCallId, params) {
        const result = classifyLoopIntent(params.text);
        return {
          content: textOf(renderIntent(result)),
          details: { kind: "loop-next", ok: true, ...result },
        };
      },
    });

    pi.registerTool({
      name: LOOP_APPROVE_TOOL_NAME,
      label: "批准任务",
      description: "人审门：批准一个挂起的任务，把它标记为完成（产物你已经看过了）。",
      parameters: ApprovalParams,
      defaultActive: false,
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        return decideAndApply(ctx.cwd, params.taskId, "approve", undefined);
      },
    });

    pi.registerTool({
      name: LOOP_REJECT_TOOL_NAME,
      label: "打回任务",
      description: "人审门：打回一个挂起的任务，必须写清要改什么；意见会进反馈账本，下次派活带上。",
      parameters: ApprovalParams,
      defaultActive: false,
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        if (!params.feedback || !params.feedback.trim()) {
          return {
            content: textOf("打回必须写 feedback：没有理由的打回等于让 worker 再猜一次。"),
            details: { kind: "loop-approve", ok: false, error: "E_FEEDBACK_REQUIRED" },
          };
        }
        return decideAndApply(ctx.cwd, params.taskId, "reject", params.feedback);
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
