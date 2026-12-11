/**
 * 派活闸门的「接线层」—— 判据在 `delegate-gate.ts`（纯函数），这里只管
 * **进程内事实**：哪个会话这一轮碰过哪些文件、这一轮派没派过活。
 *
 * 为什么单独一层：判据要能脱离运行时被完整断言（gate 是纯函数），事实必须
 * 挂在进程里跨工具调用累积（wire 是薄状态）。两层分开，判据改一次就够。
 *
 * 落盘位置（实测，见 `grep -rn "writeFileSync" agent-host`）：
 *   · `write` / `edit` 真正的 `fs.writeFile` 在 SDK 内部
 *     （`node_modules/@earendil-works/pi-coding-agent/dist/core/tools/*.js`），
 *     本仓库改不到；`agent-host/file-apply.ts:63` 的 `writeFileAtomic` 只服务
 *     聊天代码块覆盖，工具链不经过它。
 *   · 仓库侧唯一能在**落盘前**拒绝的位置是扩展钩子 `pi.on("tool_call")`
 *     （返回 `{block:true, reason}` 即工具错误，与 plan 模式同一个机制）。
 *     已接：`agent-host/desktop-tool-guard-extension.ts`（通用护栏层，
 *     rpc-manager 每个会话都注册）——写类工具落盘前 `guardWrite()`，
 *     `tool_result` 成功后 `noteTouch()`，spawn / `fleet assign` 类调用
 *     `noteDelegated()`。
 *     同一钩子在 `agent-host/desktop-approval-extension.ts:367` 另有一份
 *     `delegate-gate` 的 round 版接线（他人未提交改动，未动）。
 *
 * 未开闸（`PIFORGE_DELEGATE` 未设/为 0）：`guardWrite()` 第一行就 return null，
 * 不读 Map、不建数组；接线处也先判 `isDelegateEnabled()`，连路径都不解析 ——
 * 未开闸的路径零开销、零行为变化。
 */
import {
  delegateMessage,
  delegateVerdict,
  isDelegateEnabled,
  type DelegateState,
} from "./delegate-gate.ts";

export interface WireInput {
  sessionId: string;
  path: string;
}

/** 每个会话最多记这么多条触碰，超出按 FIFO 淘汰（长会话不该无限长）。 */
export const MAX_WIRE_TOUCHES = 200;

/** sessionId → 这个会话已落盘的路径（按触碰顺序，可重复）。 */
const touches = new Map<string, string[]>();
/** 这一轮已经真的派过活的会话。 */
const delegated = new Set<string>();

/** 记一次落盘。只在**写入成功之后**调用（被拦下/报错的调用不该占目录跨度）。 */
export function noteTouch(input: WireInput): void {
  const path = typeof input.path === "string" ? input.path.trim() : "";
  if (!path) return;
  const list = touches.get(input.sessionId);
  if (!list) {
    touches.set(input.sessionId, [path]);
    return;
  }
  list.push(path);
  if (list.length > MAX_WIRE_TOUCHES) list.splice(0, list.length - MAX_WIRE_TOUCHES);
}

/** 记一次真实派活：本会话之后的跨目录落盘整体放行。 */
export function noteDelegated(sessionId: string): void {
  if (!sessionId) return;
  delegated.add(sessionId);
}

/**
 * 落盘前问一次：这次写进去会不会跨到第二个顶层目录、而本会话还没派过活。
 * 返回 null = 放行；返回值 = 原样作为工具错误的 reason。
 */
export function guardWrite(
  input: WireInput,
  env: Record<string, string | undefined> = process.env,
): string | null {
  // 未开闸：不读 Map、不建数组，一字不改。
  if (!isDelegateEnabled(env)) return null;
  const touched = touches.get(input.sessionId);
  const state: DelegateState = {
    touched: touched ? [...touched, input.path] : [input.path],
    delegated: delegated.has(input.sessionId),
  };
  return delegateMessage(delegateVerdict(state, { enabled: true }));
}

/** 测试用：清空全部会话事实。 */
export function resetWireForTest(): void {
  touches.clear();
  delegated.clear();
}
