/**
 * worker 状态行的**写者**。
 *
 * 为什么需要它：`lib/collab/session-health.ts` 早就在读 `.pi/crew/<id>.status` 与
 * `.pi/crew.status`，但全仓没有任何地方写这两份文件 —— 面板上的 worker 徽标一直是空壳，
 * 读者读得再对也没东西可读。这份文件只做一件小事：把「一行状态」追加落盘。
 *
 * 两条纪律：
 *   1. **状态行是协议，不是日志。** 行首必须是公认前缀加冒号（见 CREW_STATUS_PREFIXES）。
 *      不认识的写法直接拒绝并回原因：放进去之后它会被 parseStatusLog 静默跳过，
 *      调用方却以为写成功了 —— 那种"写了但没生效"比报错更难查。
 *   2. **追加不覆盖。** 当前态由事件序列归并得出（reconcileCrewState），
 *      覆盖写会把「done 之后又 working」这类历史抹掉，归并规则就失去了输入。
 */

import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

/** 状态行前缀白名单：与 lib/collab/crew-status.ts 的解析正则同一组词。 */
export const CREW_STATUS_PREFIXES = [
  "working",
  "needs-decision",
  "blocked",
  "paused",
  "done",
  "failed",
  "resolved",
] as const;

/** worker 状态行目录：文件名 = `<agentId>.status`，与读侧（readCrewStates）同一个约定。 */
export const CREW_STATUS_DIR_RELATIVE = join(".pi", "crew");

const PREFIX_LINE = /^(working|needs-decision|blocked|paused|done|failed|resolved)\s*:/i;

export interface AppendCrewStatusInput {
  cwd: string;
  /** worker id。会拼进文件名，所以必须挡掉路径分隔符与 `..`。 */
  agentId: string;
  /** 一行状态，形如 `blocked: 等 coder 的 worktree 建好`。 */
  line: string;
}

export interface AppendCrewStatusResult {
  ok: boolean;
  /** 实际写入的文件（失败时是打算写的位置）。 */
  path?: string;
  /** 失败原因，直接可以给人看。 */
  reason?: string;
}

/**
 * agentId 只允许当文件名用。
 *
 * 不挡 `../` 的话，一个被模型拼出来的 id 就能把状态行写到工作区外面去；
 * 而状态行内容是模型可控的文本，等于给它开了一条任意路径追加写的口子。
 */
function safeAgentId(agentId: string): string | null {
  const id = (agentId ?? "").trim();
  if (!id) return null;
  if (id.includes("/") || id.includes("\\") || id.includes("..")) return null;
  if (id.includes("\0")) return null;
  return id;
}

/**
 * 追加一行 worker 状态。
 *
 * 目录不存在就建：绝大多数工作区还没写过状态行，第一次写就失败会让调用方放弃集成。
 * 写失败由宿主侧降级成 console.warn —— 状态行是**附加信息**，不该挡住派活本身。
 */
export function appendCrewStatus(input: AppendCrewStatusInput): AppendCrewStatusResult {
  const id = safeAgentId(input.agentId);
  if (!id) {
    return { ok: false, reason: "agentId 不合法（不能为空、不能含路径分隔符或 ..）" };
  }
  const raw = String(input.line ?? "");
  if (/[\r\n]/.test(raw)) {
    return { ok: false, reason: "状态行必须是一行：内容里不能有换行" };
  }
  const line = raw.trim();
  if (!PREFIX_LINE.test(line)) {
    return {
      ok: false,
      reason: "状态行必须以 " + CREW_STATUS_PREFIXES.join(" / ") + " 之一加冒号开头：收到 " + JSON.stringify(line),
    };
  }
  const path = join(input.cwd, CREW_STATUS_DIR_RELATIVE, id + ".status");
  try {
    mkdirSync(join(input.cwd, CREW_STATUS_DIR_RELATIVE), { recursive: true });
    appendFileSync(path, line + "\n", "utf8");
    return { ok: true, path };
  } catch (error) {
    return { ok: false, path, reason: "状态行写不进去：" + (error instanceof Error ? error.message : String(error)) };
  }
}
