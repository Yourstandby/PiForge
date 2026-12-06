/**
 * Inline pi extension: `dispatch_remote`.
 *
 * 让主 Agent 把「一件整活」派给另一台已配对的机器。省 token 的全部收益都在这里：
 * peer 表、心跳、负载、能力标签一律不进 prompt —— 模型只说「我要派什么」，
 * 选哪台机器由宿主侧的硬规则决定（见 fabric/dispatch.ts 的 choosePeer）。
 */
import { Type } from "typebox";
import { registerDomainAction } from "./domain-tools.ts";
import type { ExtensionAPI, ExtensionFactory, InlineExtension } from "./sdk-adapter.ts";
import { FABRIC_CONTINUE_TOOL_NAME, FABRIC_DISPATCH_TOOL_NAME } from "./aux-tool-names.ts";
import type { FollowupInput, FollowupResult, SubmitInput, SubmitResult } from "./fabric/dispatcher.ts";
import { describeWorkspace } from "./fabric/fabric-worktree.ts";

export { FABRIC_CONTINUE_TOOL_NAME, FABRIC_DISPATCH_TOOL_NAME };

/**
 * 派活的落地实现由 Host 注入：扩展本身不持有 FabricService
 * （否则 rpc-manager 与 server 之间要多传一层依赖）。
 */
export type FabricDispatchFn = (input: SubmitInput) => Promise<SubmitResult>;

let dispatchFn: FabricDispatchFn | null = null;
/** 续跑的落地实现同样由 Host 注入：扩展不持有 FabricService。 */
let followupFn: FabricFollowupFn | null = null;

export type FabricFollowupFn = (input: FollowupInput) => Promise<FollowupResult>;

/** Host 启动 Fabric 时注册；传 null 关闭（测试与「Fabric 未启用」场景）。 */
export function setFabricDispatch(fn: FabricDispatchFn | null): void {
  dispatchFn = fn;
}

export function setFabricFollowup(fn: FabricFollowupFn | null): void {
  followupFn = fn;
}

export function hasFabricDispatch(): boolean {
  return dispatchFn !== null;
}

const ContinueRemoteParams = Type.Object({
  sessionId: Type.Optional(
    Type.String({ description: "续跑会话 id：dispatch_remote 返回的 sessionId。" }),
  ),
  taskId: Type.Optional(
    Type.String({ description: "原始任务 id；没有 sessionId 时用它反查会话。" }),
  ),
  instructions: Type.String({
    description: "这一轮的增量要求：改什么、怎么验收。远端看不到这段对话。",
  }),
});

const DispatchRemoteParams = Type.Object({
  task: Type.String({
    description:
      "完整、自包含的任务说明：目标、涉及的文件、怎么验收。远端机器看不到这段对话。",
  }),
  need: Type.Optional(
    Type.Array(Type.String(), {
      description:
        "任务需要的能力标签（例如 [\"build\"]、[\"gpu\"]）。只有具备全部标签且空闲的机器才会接活；留空表示任何机器都行。",
    }),
  ),
  estimatedMs: Type.Optional(
    Type.Number({
      description: "预计耗时（毫秒）。少于 60 秒的活宿主会判定本地更快并直接拒绝派发，默认 300000。",
    }),
  ),
});

/** tool 的 details 形状统一：分支之间不能各推各的类型（否则 execute 的返回类型会分叉）。 */
export interface FabricToolDetails {
  kind: "fabric";
  ok: boolean;
  error?: string;
  taskId?: string;
  peerId?: string;
  deadlineClass?: string;
  sessionId?: string;
}

function fabricDetails(details: FabricToolDetails): FabricToolDetails {
  return details;
}
/** 派活失败时的说法：模型据此决定「本地干」还是「换个说法再派」。 */
function explain(result: Extract<SubmitResult, { ok: false }>): string {
  switch (result.code) {
    case "E_LOCAL_FASTER":
      return "这件事本地跑更快（少于 1 分钟），自己做完，不要派给别的机器。";
    case "E_NO_PEERS":
      return "还没有已配对的机器。让用户在「机器」面板里配对一台，或本地完成这件事。";
    case "E_PEER_OFFLINE":
      return "已配对的机器都不在线。本地完成，或等对端恢复后再派。";
    case "E_PEER_BUSY":
      return "拥有这项能力的机器都在忙。可以稍后再派，或拆小后本地做。";
    case "E_NO_LABEL":
      return "没有机器具备这次要的能力标签。检查 need 是否写错，或本地完成。";
    case "E_GRANT_TOO_LOW":
      return "对端给本机的权限档位不够（例如只读）。让用户重新配对并提高档位。";
    default:
      return `派发失败（${result.code}）：${result.reason}`;
  }
}

export function createDesktopFabricFactory(): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    registerDomainAction(pi, "fleet", "dispatchRemote", {
      name: FABRIC_DISPATCH_TOOL_NAME,
      label: "Dispatch to Another Machine",
      description:
        "Delegate one self-contained task to another paired PiForge machine that has the required capability and is idle. " +
        "The remote machine runs it in its own isolated workspace and returns a short report with the files it changed. " +
        "Tasks under a minute are rejected on purpose: sending them out is slower than doing them here.",
      promptSnippet: "Delegate a longer, self-contained task to another paired machine",
      promptGuidelines: [
        "Write the task as a standalone brief: the remote machine cannot see this conversation.",
        "Only dispatch work that is likely to take minutes (builds, large refactors, installs); do short work yourself.",
        "After it returns, read the report and decide whether to merge the changes yourself.",
      ],
      parameters: DispatchRemoteParams,
      defaultActive: false,
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        if (!dispatchFn) {
          return {
            content: [{ type: "text" as const, text: "跨机派活未启用（本机没有启动 Fabric）。本地完成这件事。" }],
            details: fabricDetails({ kind: "fabric", ok: false, error: "E_DISABLED" }),
          };
        }
        const task = params.task?.trim() ?? "";
        if (!task) {
          return {
            content: [{ type: "text" as const, text: "task 不能为空。" }],
            details: fabricDetails({ kind: "fabric", ok: false, error: "E_INVALID_PARAMS" }),
          };
        }
        const estimatedMs = typeof params.estimatedMs === "number" ? params.estimatedMs : 300_000;
        const labels = Array.isArray(params.need)
          ? params.need.filter((item): item is string => typeof item === "string")
          : [];
        // 按预计时长自动选期限档：用统一值必然在「短任务等太久」和「长任务被误杀」之间二选一。
        const deadlineClass = estimatedMs >= 900_000 ? "long" : estimatedMs >= 120_000 ? "build" : "quick";
        try {
          // workspaceHint 用「仓库远端 URL」而不是本机路径：对端按 URL 找缓存克隆，
          // 没有就克隆一份。只有仓库没有 origin 时才退回本地路径（同构路径假设）。
          const workspaceHint = ctx?.cwd
            ? await describeWorkspace(ctx.cwd).catch(() => ctx.cwd ?? "")
            : "";
          const result = await dispatchFn({
            prompt: task,
            labels,
            estimatedMs,
            deadlineClass,
            workspaceHint,
            // 默认保留会话：复杂任务跑完还能「再改一下」，不必重新派。
            continuable: true,
            // 黑板归属从 ctx 取：让模型自报就等于允许它把别人的黑板内容带出去。
            ...(ctx?.sessionManager?.getSessionId
              ? { boardSession: ctx.sessionManager.getSessionId() }
              : {}),
          });
          if (result.ok === false) {
            return {
              content: [{ type: "text" as const, text: explain(result) }],
              details: fabricDetails({ kind: "fabric", ok: false, error: result.code }),
            };
          }
          return {
            content: [
              {
                type: "text" as const,
                text:
                  `已派给机器 ${result.peerId}（taskId ${result.taskId}，档位 ${deadlineClass})` +
                  (result.sessionId ? `，会话 ${result.sessionId}` : "") +
                  "。远端在自己的隔离工作区里跑，完成后报告与改动文件会出现在「机器」面板的任务列表里；" +
                  (result.sessionId
                    ? "会话会保留 15 分钟：要它接着改，用 continue_remote 带上 sessionId。"
                    : "对端不支持续跑，这一轮是一次性任务。"),
              },
            ],
            details: fabricDetails({
              kind: "fabric",
              ok: true,
              taskId: result.taskId,
              peerId: result.peerId,
              deadlineClass,
              ...(result.sessionId ? { sessionId: result.sessionId } : {}),
            }),
          };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return {
            content: [{ type: "text" as const, text: `派发失败：${message}` }],
            details: fabricDetails({ kind: "fabric", ok: false, error: message }),
          };
        }
      },
    });

    registerDomainAction(pi, "fleet", "continueRemote", {
      name: FABRIC_CONTINUE_TOOL_NAME,
      label: "Continue on Another Machine",
      description:
        "Send a follow-up instruction to an earlier remote task whose session was kept alive. " +
        "The remote machine resumes in the same isolated workspace with the previous conversation as context, " +
        "so it can fix or extend what it just did instead of starting over from a blank slate.",
      promptSnippet: "Follow up on an earlier remote task in the same workspace",
      promptGuidelines: [
        "Only use this for work a remote machine already ran; pass the sessionId it returned (or the original taskId).",
        "Write the delta only: what is still wrong, what to change, how to verify it.",
        "If the answer is E_NO_SESSION the session expired — dispatch a new remote task instead of retrying.",
        "Loop here for multi-round remote work: dispatch, read the report, continue with the fixes, then merge.",
      ],
      parameters: ContinueRemoteParams,
      defaultActive: false,
      async execute(_toolCallId, params) {
        if (!followupFn) {
          return {
            content: [{ type: "text" as const, text: "跨机续跑未启用（本机没有启动 Fabric）。本地完成这件事。" }],
            details: fabricDetails({ kind: "fabric", ok: false, error: "E_DISABLED" }),
          };
        }
        const prompt = params.instructions?.trim() ?? "";
        const sessionId = params.sessionId?.trim() ?? "";
        const taskId = params.taskId?.trim() ?? "";
        if (!prompt) {
          return {
            content: [{ type: "text" as const, text: "instructions 不能为空：写清这一轮要改什么。" }],
            details: fabricDetails({ kind: "fabric", ok: false, error: "E_INVALID_PARAMS" }),
          };
        }
        if (!sessionId && !taskId) {
          return {
            content: [{ type: "text" as const, text: "需要 sessionId 或原始 taskId 才能续跑。" }],
            details: fabricDetails({ kind: "fabric", ok: false, error: "E_INVALID_PARAMS" }),
          };
        }
        try {
          const result = await followupFn({
            ...(sessionId ? { sessionId } : {}),
            ...(taskId ? { taskId } : {}),
            prompt,
          });
          if (result.ok === false) {
            return {
              content: [{ type: "text" as const, text: `续跑失败（${result.code}）：${result.reason}` }],
              details: fabricDetails({ kind: "fabric", ok: false, error: result.code }),
            };
          }
          return {
            content: [
              {
                type: "text" as const,
                text:
                  `已续跑第 ${result.attempt} 轮（taskId ${result.taskId}，会话 ${result.sessionId}）。` +
                  "结果同样会出现在「机器」面板的任务列表里；需要再改就继续 continue_remote。",
              },
            ],
            details: fabricDetails({
              kind: "fabric",
              ok: true,
              taskId: result.taskId,
              peerId: result.peerId,
              sessionId: result.sessionId,
            }),
          };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return {
            content: [{ type: "text" as const, text: `续跑失败：${message}` }],
            details: fabricDetails({ kind: "fabric", ok: false, error: message }),
          };
        }
      },
    });
  };
}

export function desktopFabricInlineExtension(): InlineExtension {
  return { name: "desktop-fabric", factory: createDesktopFabricFactory() };
}
