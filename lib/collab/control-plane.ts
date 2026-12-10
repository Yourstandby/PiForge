/**
 * 数据面 / 控制面分离 —— 「说给 worker 听的话」和「动 worker 的手」不许走同一个入口。
 *
 * 借来的教训（firstmate 的 fm-send vs fm-control）：把 `interrupt`、`exit` 这类生命周期
 * 指令当普通文本发出去，worker 会把它们**当话题推理**（"好，我来中断一下…"然后继续干），
 * 而不是执行。反过来，一条本该打断的指令混在聊天流里，也没人保证它真的执行了。
 * 所以两边必须分开，且各自有明确的合法性判据：
 *
 *   数据面（DATA_PLANE_COMMANDS）= prompt / follow_up / steer —— 只送文本给模型；
 *   控制面（CONTROL_PLANE_COMMANDS）= abort / fork / compact / set_model / collab_lane
 *     —— 改会话的形态与生命周期，不经模型。
 *
 * PiForge 的现实约束：控制面命令已经存在（Host 的 RPC 分支），缺的是**界线**：
 * 自动通道（收尾守卫的续轮、派发兜底）目前可以发出任何文本，包括一条"请中断"。
 * 这个模块给自动通道加一道 fail-closed 的闸：命中控制意图就拒绝，并指出正确入口。
 *
 * 人在黑板上写的文本不进这道闸 —— 人的原话是权威，拒绝人说话是本末倒置。
 * 闸只拦**系统自动生成**的那一类（sendFollowUp）。
 */

/** 只送文本的命令。别往这里加 abort —— 混进来就等于没有边界。 */
export const DATA_PLANE_COMMANDS = ["prompt", "follow_up", "steer"] as const;
/** 改形态/生命周期的命令：不过模型，直接对 Host 下。 */
export const CONTROL_PLANE_COMMANDS = ["abort", "fork", "compact", "set_model", "collab_lane"] as const;

export type DataPlaneCommand = (typeof DATA_PLANE_COMMANDS)[number];
export type ControlPlaneCommand = (typeof CONTROL_PLANE_COMMANDS)[number];

/** worker 级的两个控制动作。restart 需要重建会话，不是一条 RPC 能办完的。 */
export const WORKER_CONTROL_ACTIONS = ["interrupt", "restart"] as const;
export type WorkerControlAction = (typeof WORKER_CONTROL_ACTIONS)[number];

export interface ControlIntent {
  action: WorkerControlAction;
  /** 命中的原词，报错时原样回显，免得人猜是哪一句触发的。 */
  verb: string;
}

/**
 * 显式标记：`[@control:interrupt]` / `[@control:restart]`。
 *
 * 系统通道想表达控制意图时用它，不要靠自然语言碰运气。与决策 key 的
 * `[key=xxx]` 同一套写法，人眼也读得懂。
 */
const CONTROL_MARKER = /\[@control:(interrupt|restart)\]/i;

/** 中文里表示「动手」的那些动词。收窄到这些，避免误伤正常叙述。 */
const VERB = "(中断|打断|终止|停掉|停下|停止|退出|结束|重启|重新启动|重开|杀掉|kill|abort|interrupt|stop|restart|relaunch)";
/** 必须是**对象**：光有动词不算命令（"我打断了这个思路"不是命令）。 */
const TARGET = "(会话|窗口|agent|worker|进程|任务|这一轮|这轮|当前|你自己|自己)";
/**
 * 命令的形状：句首（允许礼貌前缀）+ 动词 + 可选量词 + 对象。
 * 句首锚定是刻意的：句中出现动词多半是在描述（"它自己退出了"），不是在下令。
 */
const COMMAND_SHAPE = new RegExp(
  "^(?:请|麻烦|帮我|立刻|马上|现在|直接)?\\s*" + VERB + "\\s*(?:一下|下)?\\s*(?:这个|当前|你的)?\\s*" + TARGET,
);

const RESTART_VERBS = ["重启", "重新启动", "重开", "relaunch", "restart"];

function hasRestartVerb(verb: string): boolean {
  const lower = verb.toLowerCase();
  return RESTART_VERBS.some((item) => item.toLowerCase() === lower);
}

/**
 * 判定一段文本是不是「在下令控制 worker」。
 *
 * 判定顺序：显式标记优先（它是确定的），然后才是句首命令形状。两条都不中就是 null，
 * 也就是「当普通文本处理」——宁可漏判（人写的怪句子仍会被当文本发出去），
 * 也不要误判（把正常的任务描述当控制意图拦掉，那是在挡人干活）。
 */
export function classifyControlIntent(text: string | undefined | null): ControlIntent | null {
  const body = String(text ?? "").trim();
  if (body.length === 0) return null;

  const marked = CONTROL_MARKER.exec(body);
  if (marked) return { action: marked[1].toLowerCase() as WorkerControlAction, verb: "[@control:" + marked[1].toLowerCase() + "]" };

  const hit = COMMAND_SHAPE.exec(body);
  if (!hit) return null;
  const verb = hit[1] ?? "";
  return { action: hasRestartVerb(verb) ? "restart" : "interrupt", verb };
}

/** 数据面闸门：命中控制意图就抛，错误里给出正确入口。 */
export function assertDataPlaneText(text: string | undefined | null, channel = "文本通道"): void {
  const intent = classifyControlIntent(text);
  if (!intent) return;
  throw new Error(
    channel +
      "不能用来下发控制意图：检测到「" +
      intent.verb +
      "」。生命周期动作用 controlWorker(sessionId, \"" +
      intent.action +
      "\")" +
      (intent.action === "restart" ? "（需重建会话，会明确拒绝而不是假装成功）" : "") +
      "，或在文本里写 [@control:" +
      intent.action +
      "] 让调用方识别。",
  );
}

export interface ControlOutcome {
  ok: boolean;
  action: WorkerControlAction;
  /** 失败原因：人话，直接能看。 */
  reason?: string;
}

export interface ControlDeps {
  /** 把一条控制面命令送到 Host（调用方注入，便于单测）。 */
  post: (command: Record<string, unknown>) => Promise<unknown>;
}

/**
 * 执行一个 worker 控制动作。
 *
 * interrupt 有确定的一条 RPC（abort）能办到，所以真执行。
 * restart **不假装支持**：它要销毁并重建会话（Host 侧 create/destroy），一条 abort
 * 或者一段"请重启你自己"的文本都办不到。与其让它看起来像成功，不如明确拒绝 ——
 * firstmate 的「拒绝而不是汇报成功」在同一条原则上。
 */
export async function controlWorker(
  action: WorkerControlAction,
  deps: ControlDeps,
): Promise<ControlOutcome> {
  if (action === "interrupt") {
    try {
      await deps.post({ type: "abort" });
      return { ok: true, action };
    } catch (error) {
      return { ok: false, action, reason: error instanceof Error ? error.message : String(error) };
    }
  }
  return {
    ok: false,
    action,
    reason: "restart 需要重建会话（Host 侧销毁 + 创建），控制面这一层办不到；请在前端重开会话，不要用文本让 worker 自己重启。",
  };
}
