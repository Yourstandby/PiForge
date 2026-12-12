/**
 * 常驻席位的串行队列：serial-change 的载体。
 *
 * 为什么需要它：serial-change 是最高频的任务类（改一行也属于这一类），
 * 每单起一个子 Agent 就要付一次冷启动（几百 MB 会话加载），人等到失去耐心就
 * 会回去自己改 —— 那正是权限模型变成装饰的路径。所以小活进队列，由一个常驻
 * 席位顺序消费。
 *
 * 一个刻意的取舍：超时只**标记** stalled 并通知，不强行开下一单。
 * 同一个 checkout 上并发两个 writer 比僵死更危险（文件撞车不可回滚地混在一起），
 * 所以让位必须由人决定（关掉那一单或中止它），队列不替人做决定。
 */
export interface SeatJob {
  sessionId: string;
  seat: string;
  task: string;
  files: readonly string[];
  /** 席位显示名（Coder / UI…）：队列消费时要原样交给 spawn。 */
  readonly name?: string;
  /** 工作目录：同一条队列可能被不同 cwd 的调用复用，所以随 job 走。 */
  readonly cwd?: string;
}

export type JobRunner = (job: SeatJob) => Promise<void>;

export type EnqueueOutcome = "accepted" | "duplicate" | "closed";

export interface SeatQueue {
  enqueue(job: SeatJob): EnqueueOutcome;
  /** 排队中（不含正在跑的）条数。 */
  pending(): number;
  running(): boolean;
  /** 等队列排空；测试与收尾用。 */
  drain(): Promise<void>;
  /**
   * 丢掉还没开跑、且匹配的那几单；返回丢掉的条数。
   *
   * 人点「停止」时用：子 Agent 一收尾，pump 会立刻取下一份活 —— 不清队列，
   * 「刚打断，又起一份一模一样的活」就永远解释不清。正在跑的那一单不归这里管，
   * 它得靠真 abort 停。
   */
  drop(predicate: (job: SeatJob) => boolean): number;
  /** 关掉：之后入队返回 closed（协作 lane 结束时调用）。 */
  close(): void;
}

export interface SeatQueueOptions {
  run: JobRunner;
  /** 超过这个时长只记 stalled（默认 5 分钟：一次多文件改动的合理上限）。 */
  timeoutMs?: number;
  onStall?: (job: SeatJob, elapsedMs: number) => void;
  now?: () => number;
}

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;

function keyOf(job: SeatJob): string {
  return job.sessionId + "|" + job.seat + "|" + job.task.trim();
}

export function createSeatQueue(options: SeatQueueOptions): SeatQueue {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const now = options.now ?? Date.now;
  const jobs: SeatJob[] = [];
  const seen = new Set<string>();
  let busy = false;
  let closed = false;
  let idle: (() => void) | null = null;

  const settle = (): void => {
    if (!busy && jobs.length === 0 && idle) {
      const done = idle;
      idle = null;
      done();
    }
  };

  const pump = async (): Promise<void> => {
    if (busy) return;
    const job = jobs.shift();
    if (!job) {
      settle();
      return;
    }
    busy = true;
    const startedAt = now();
    const timer = setTimeout(() => options.onStall?.(job, now() - startedAt), timeoutMs);
    try {
      await options.run(job);
    } finally {
      clearTimeout(timer);
      seen.delete(keyOf(job));
      busy = false;
      void pump();
    }
  };

  return {
    enqueue(job) {
      if (closed) return "closed";
      const key = keyOf(job);
      if (seen.has(key)) return "duplicate";
      seen.add(key);
      jobs.push(job);
      void pump();
      return "accepted";
    },
    pending: () => jobs.length,
    running: () => busy,
    drop(predicate) {
      let dropped = 0;
      for (let index = jobs.length - 1; index >= 0; index -= 1) {
        const job = jobs[index]!;
        if (!predicate(job)) continue;
        jobs.splice(index, 1);
        /* seen 也要清：同一句话之后再派一次，不该被判成 duplicate 悄悄丢掉。 */
        seen.delete(keyOf(job));
        dropped += 1;
      }
      if (jobs.length === 0) settle();
      return dropped;
    },
    drain() {
      if (!busy && jobs.length === 0) return Promise.resolve();
      return new Promise<void>((resolve) => {
        idle = resolve;
      });
    },
    close() {
      closed = true;
      jobs.length = 0;
      settle();
    },
  };
}
