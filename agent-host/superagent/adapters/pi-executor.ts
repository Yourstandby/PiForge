/**
 * PiForgeExecutor：把 dsh-superagent 的 `Executor` 端口接到 PiForge 的子 Agent 上。
 *
 * 上游的 Executor 是「排队 + 回调」语义：start/deliver/stop 只负责排队，真正干活的是
 * 宿主（上游是 DSH Session），结果通过 Engine 的回调（assignmentStarted / report /
 * inputsDelivered / inputsRead）回到域里。这里保持同一套语义，只是宿主换成
 * `spawnSubagent`：一次 spawn = 一个 Assignment 的一轮。
 *
 * P1 的边界（故意留白，别在这里长）：
 *   - 没有持久化：重启后 inflight 丢失，恢复靠 P2 的 effects 表 + `assignmentInterrupted`。
 *   - 没有后台作业/唤醒：subagent 一轮跑完就算一轮，不像上游会为 shell job 保槽。
 *   - 没有 worktree：目录就是 `<root>/<short name>`，接 orchestrator 是 P1.5。
 *
 * 与上游的语义对照（docs/003）：
 *   spawn 成功          → report ready（等一个人来看结果）
 *   spawn 报错 / 抛异常  → report failed
 *   Engine 主动 stop     → 杀进程，不写 report（Assignment 已在域里结束）
 *   期间到达的新输入     → 下一轮 brief 带上，inputsDelivered/inputsRead 如实回报
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Effects } from "../effects.ts";
import type {
  AssessmentOutcome,
  Assignment,
  Engine,
  Executor,
  Ticket,
} from "../../../packages/superagent-core/src/core/index.ts";

/** 一次 spawn 的产物：与 `SpawnSubagentResult` 的可用子集对齐，测试里可直接喂假的。 */
export interface SpawnOutcome {
  ok: boolean;
  text: string;
  error?: string;
}

export interface PiForgeExecutorOptions {
  /** 执行根目录；每个 ticket 一个子目录。 */
  root: string;
  /** 真正派活的那一下：生产实现包 `spawnSubagent`，测试实现是可控的假函数。 */
  spawn: (input: { name: string; task: string; cwd: string }) => Promise<SpawnOutcome>;
  /** 杀一轮：生产实现包 `stopSubagent`。 */
  stop?: (name: string) => boolean;
  /** 建目录（默认 mkdirSync recursive）。 */
  mkdir?: (dir: string) => void;
  /**
   * 在第一次派活前准备执行目录：接 `git worktree add` 就在这里。
   * 给了它就不再用 mkdir；抛错按"准备失败"处理（Ticket 报 failed，不静默空跑）。
   */
  prepareDir?: (ticket: Ticket) => void | Promise<void>;
  /** 同时在跑多少个 worker（上游叫 worker slot，默认 1，给人留的那一个槽由 Engine 决定，不在这里）。 */
  concurrency?: number;
  now?: () => string;
  log?: (message: string) => void;
  /**
   * 持久化队列。给了它，`start` 就只入队（kind=launch），由 effect handler 在提交之后真正启动；
   * 进程崩在两者之间，重启后这一行还在，派工不会丢。不给就是纯内存队列（单元测试用）。
   */
  effects?: Effects;
  /** 读最新的 Ticket：effect 回调手里只有 id，重启后必须从库里拿真相，不能靠内存里的旧对象。 */
  readTicket?: (id: string) => Ticket | undefined;
}

interface Job {
  ticket: Ticket;
  assignmentId: string;
  /** 这一轮是被人/事件唤醒的（带了新输入），不是第一次启动。 */
  wake?: true;
}

/** 一个 Assignment 最多连续跑几轮（带新输入续跑的硬上限，防抖）。 */
export const MAX_TURNS_PER_ASSIGNMENT = 3;

/** 通知文本的硬上限：报告进的是人的视野，不是日志。 */
const SUMMARY_LIMIT = 2000;

/** Ticket 的短名：目录名、分支名、PR 归属都认它，所以必须稳定且只含安全字符。 */
export function shortName(preferred: string | undefined, ticketId: string): string {
  const slug = (preferred ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return slug || `ticket-${ticketId.slice(-8)}`;
}

/** 交给 worker 的任务书：一句做什么，一句范围，其余是路由备注。 */
export function briefOf(outcome: Extract<AssessmentOutcome, { kind: "accept" }>): string {
  const lines = [outcome.title.trim(), `范围：${outcome.scope.trim()}`];
  if (outcome.note?.trim()) lines.push("", outcome.note.trim());
  if (outcome.rules?.length) lines.push("", `依据：${outcome.rules.join(", ")}`);
  return lines.join("\n");
}

export class PiForgeExecutor implements Executor {
  private readonly engine: () => Engine;
  private readonly options: PiForgeExecutorOptions;
  private readonly concurrency: number;
  private readonly queue: Job[] = [];
  /** ticketId → 正在跑的 job；幂等键的另一半（同一个 assignment 不会派两次）。 */
  private readonly inflight = new Map<string, Job>();
  /** 一轮在跑时到达的输入，下一轮 brief 带上。 */
  private readonly waiting = new Map<string, { id: string; text: string }[]>();
  private readonly cancelled = new Set<string>();
  private running = 0;
  private connected = false;

  constructor(engine: () => Engine, options: PiForgeExecutorOptions) {
    this.engine = engine;
    this.options = options;
    this.concurrency = Math.max(1, options.concurrency ?? 1);
  }

  /**
   * 给 Ticket 定短名、目录与任务书。Engine 在创建 Ticket 的同一个事务里调用它，
   * 所以这里必须是纯函数（不建目录、不碰磁盘）。
   */
  prepare(ticket: Ticket, outcome: Extract<AssessmentOutcome, { kind: "accept" }>): Ticket {
    if (ticket.execution) return ticket;
    const name = shortName(outcome.name ?? ticket.title, ticket.id);
    return {
      ...ticket,
      execution: { name, directory: join(this.options.root, name), assignment: briefOf(outcome) },
    };
  }

  start(ticket: Ticket, assignment: Assignment): void {
    if (this.options.effects) {
      this.options.effects.enqueue("launch", assignment.id, { ticketId: ticket.id, assignmentId: assignment.id });
      return;
    }
    this.enqueue({ ticket, assignmentId: assignment.id });
  }

  /**
   * 启动一个待跑的 Assignment。payload 里只有 id，Ticket 现场重读：
   * 重启后内存里什么都没有，库才是真相。已结束的 Ticket、不是最新的 Assignment、
   * 或者已经不是 pending 的，都直接放过（effect 行正常清掉，不重试）。
   */
  launch(ticketId: string, assignmentId: string): Promise<void> {
    const ticket = this.options.readTicket?.(ticketId);
    if (!ticket || ticket.ended) return Promise.resolve();
    const latest = ticket.assignments.at(-1);
    if (!latest || latest.id !== assignmentId || latest.state !== "pending") return Promise.resolve();
    if (this.inflight.has(ticketId)) return Promise.resolve();
    return this.execute({ ticket, assignmentId });
  }

  /** 把 launch 接到持久队列上（幂等，重复调用无副作用）。runner 每个 pass 调一次 `effects.drain()`。 */
  connect(): void {
    const effects = this.options.effects;
    if (!effects || this.connected) return;
    this.connected = true;
    effects.handle("launch", async (payload) => {
      const { ticketId, assignmentId } = payload as { ticketId: string; assignmentId: string };
      await this.launch(ticketId, assignmentId);
    }, { retry: [5_000, 300_000] });
  }

  /**
   * 把停在 `undelivered` 里的输入交给正在跑的 worker。
   * 子 Agent 一轮中途收不到消息（不像 DSH 有 inbox），所以这里只登记，
   * 由这一轮结束时开下一轮带走；没有在跑的轮次就立刻起一轮。
   */
  deliver(ticket: Ticket, assignment: Assignment): void {
    const ids = new Set(ticket.undelivered);
    const pending = ticket.inputs
      .filter((input) => ids.has(input.id))
      .map((input) => ({ id: input.id, text: describeInput(input) }));
    if (!pending.length) return;
    this.waiting.set(ticket.id, [...(this.waiting.get(ticket.id) ?? []), ...pending]);
    if (!this.inflight.has(ticket.id)) this.enqueue({ ticket, assignmentId: assignment.id, wake: true });
  }

  stop(ticket: Ticket, assignment: Assignment, reason: string): void {
    this.options.effects?.cancel("launch", assignment.id);
    this.cancelled.add(ticket.id);
    this.waiting.delete(ticket.id);
    this.options.log?.(`stop worker-${ticket.id}: ${reason}`);
    this.options.stop?.(`worker-${ticket.id}`);
    void assignment;
  }

  private enqueue(job: Job): void {
    const current = this.inflight.get(job.ticket.id);
    if (current && current.assignmentId === job.assignmentId) return;
    this.queue.push(job);
    void this.drain();
  }

  private async drain(): Promise<void> {
    while (this.running < this.concurrency && this.queue.length) {
      const job = this.queue.shift()!;
      if (this.inflight.has(job.ticket.id)) {
        // 同一个 ticket 同时只允许一轮：放回队尾，等这一轮收尾。
        this.queue.push(job);
        if (this.queue.length === 1) return;
        continue;
      }
      void this.execute(job).then(() => { void this.drain(); });
    }
  }

  /** 一个 job 的执行壳：占槽、占住 ticket、跑完释放。内存路径与持久路径共用它。 */
  private async execute(job: Job): Promise<void> {
    this.running += 1;
    this.inflight.set(job.ticket.id, job);
    try {
      await this.turn(job);
    } finally {
      this.running -= 1;
      this.inflight.delete(job.ticket.id);
    }
  }

  private async turn(job: Job): Promise<void> {
    const { ticket, assignmentId } = job;
    const execution = ticket.execution;
    if (!execution) {
      this.report(ticket.id, "failed", "没有执行目录：Ticket 缺少 execution（prepare 未被调用）");
      return;
    }
    try {
      if (this.options.prepareDir) await this.options.prepareDir(ticket);
      else (this.options.mkdir ?? ((dir: string) => mkdirSync(dir, { recursive: true })))(execution.directory);
    } catch (error) {
      this.report(ticket.id, "failed", `建目录失败：${String(error)}`);
      return;
    }

    this.engine().assignmentStarted(ticket.id, assignmentId);
    let brief = execution.assignment;
    let turns = 0;
    for (;;) {
      const pending = this.waiting.get(ticket.id);
      if (pending?.length) {
        brief = `${brief}\n\n## 期间到达的新输入\n${pending.map((item) => `- ${item.text}`).join("\n")}`;
        this.waiting.delete(ticket.id);
        this.engine().inputsDelivered(ticket.id, assignmentId, pending.map((item) => item.id));
      }
      const outcome = await this.spawn(ticket, brief);
      if (pending?.length) this.engine().inputsRead(ticket.id, pending.map((item) => item.id));
      if (this.cancelled.has(ticket.id)) return;
      turns += 1;
      const more = this.waiting.get(ticket.id);
      if (more?.length && turns < MAX_TURNS_PER_ASSIGNMENT) {
        brief = execution.assignment;
        continue;
      }
      if (outcome.ok) this.report(ticket.id, "ready", clip(outcome.text));
      else this.report(ticket.id, "failed", clip(outcome.error ?? outcome.text));
      return;
    }
  }

  private async spawn(ticket: Ticket, task: string): Promise<SpawnOutcome> {
    const execution = ticket.execution!;
    try {
      return await this.options.spawn({ name: `worker-${ticket.id}`, task, cwd: execution.directory });
    } catch (error) {
      return { ok: false, text: "", error: String(error) };
    }
  }

  private report(ticketId: string, state: "ready" | "failed", summary: string): void {
    try {
      this.engine().report(ticketId, { state, summary });
    } catch (error) {
      this.options.log?.(`report ${ticketId} 失败：${String(error)}`);
    }
  }
}

function clip(text: string): string {
  const trimmed = (text ?? "").trim();
  if (!trimmed) return "（worker 没有留下文字）";
  return trimmed.length > SUMMARY_LIMIT ? `${trimmed.slice(0, SUMMARY_LIMIT)}…` : trimmed;
}

/** 输入 → 给 worker 看的一行。上游的 Trigger 文本已经在 Source 侧裁过，这里只做前缀。 */
export function describeInput(input: Ticket["inputs"][number]): string {
  if (input.kind === "text") return `（人写的）${input.text}`;
  if (input.kind === "note") return `（别处来的上下文）${input.text}`;
  if (input.kind === "trigger") return `（新事件 ${input.triggerId}）`;
  return `（${input.kind}）`;
}
