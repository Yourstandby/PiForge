/**
 * Effects：持久化副作用队列（docs/007「Effects」的移植）。
 *
 * 一条纪律：**命令在事务里只 enqueue，不干活**。真正执行发生在提交之后，
 * 所以崩溃时最坏是"行还在队列里"，而不是"外部动作做了一半、库里没记"。
 *
 * 与上游一致的四件事：
 *   1. (kind, key) 唯一：重复入队只替换 payload、重置 attempts、把 due 提前，**不改变队列顺序**；
 *   2. 失败指数退避；`throw Later` 表示"现在不行、稍后再来"，不计失败次数；
 *   3. `ordered` 的 kind 一次只跑一行，失败的那行会挡住同 kind 后面的行（relay/notice 要保序）；
 *   4. generation 守卫：一行在跑的时候被重新入队，跑完不得把新行删掉。
 *
 * 与上游的差异：健康项（health board）还没接，失败先只记在行上；接面板时再补。
 */
import type { SuperagentStore } from "./store.ts";

/** 抛它表示"这次不算失败，过一会儿再来"（例如没有空闲 worker 槽）。 */
export class Later extends Error {}

export interface EffectHandlerOptions {
  /** 并发上限，默认 1。 */
  limit?: number;
  /** 初始与最大退避毫秒数，默认 [2000, 60000]。 */
  retry?: readonly [number, number];
  /** 一次只跑一行，且失败的行挡住同 kind 后面的行。 */
  ordered?: boolean;
}

interface Handler {
  run: (payload: unknown) => void | Promise<void>;
  limit: number;
  retry: readonly [number, number];
  ordered: boolean;
}

interface Row {
  key: string;
  value: string;
  seq: number;
  generation: number;
  attempts: number;
  due: number;
}

/** 最大退避指数，防止 2**n 溢出成 Infinity。 */
const MAX_EXPONENT = 16;
/** 单次 drain 最多迭代多少轮，防止 handler 自己制造活（真正的死循环应该被发现，不是被静默吞掉）。 */
const MAX_PASSES = 1000;

export class Effects {
  private readonly store: SuperagentStore;
  private readonly now: () => number;
  private readonly handlers = new Map<string, Handler>();
  private seq = 0;
  /** drain 重入保护：两个 pass 撞在一起时，同一行不会被跑两次。 */
  private draining = false;

  constructor(store: SuperagentStore, options: { now?: () => number } = {}) {
    this.store = store;
    this.now = options.now ?? (() => Date.now());
    const row = store.db.prepare("SELECT MAX(seq) AS max FROM effect").get() as { max: number | null } | undefined;
    this.seq = row?.max ?? 0;
  }

  /** 入队；同一个 (kind, key) 未跑完时只更新 payload 并立即到期，队列顺序不变。 */
  enqueue(kind: string, key: string, payload: unknown): void {
    this.store.db
      .prepare(
        `INSERT INTO effect (kind, key, value, seq, generation, attempts, error, due)
         VALUES (?, ?, ?, ?, 0, 0, '', ?)
         ON CONFLICT(kind, key) DO UPDATE SET
           value = excluded.value,
           generation = generation + 1,
           attempts = 0,
           error = '',
           due = excluded.due`,
      )
      .run(kind, key, JSON.stringify(payload), ++this.seq, this.now());
  }

  cancel(kind: string, key: string): void {
    this.store.db.prepare("DELETE FROM effect WHERE kind = ? AND key = ?").run(kind, key);
  }

  /** 还有没有未完成的行；给 kind（和可选的 key）用。 */
  pending(kind?: string, key?: string): boolean {
    const sql = key
      ? "SELECT 1 AS hit FROM effect WHERE kind = ? AND key = ? LIMIT 1"
      : kind
        ? "SELECT 1 AS hit FROM effect WHERE kind = ? LIMIT 1"
        : "SELECT 1 AS hit FROM effect LIMIT 1";
    const params = key ? [kind, key] : kind ? [kind] : [];
    return !!this.store.db.prepare(sql).get(...(params as string[]));
  }

  handle(kind: string, run: (payload: unknown) => void | Promise<void>, options: EffectHandlerOptions = {}): void {
    this.handlers.set(kind, {
      run,
      limit: Math.max(1, options.limit ?? 1),
      retry: options.retry ?? [2_000, 60_000],
      ordered: options.ordered ?? false,
    });
  }

  /**
   * 把当前到期的行跑完。生产里由 pass 每 2 秒调一次（对应上游 passes.ts），
   * 测试里直接 await 它，就不用跟定时器打交道。
   */
  async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      await this.passes();
    } finally {
      this.draining = false;
    }
  }

  private async passes(): Promise<void> {
    for (let pass = 0; pass < MAX_PASSES; pass += 1) {
      const tasks: Promise<boolean>[] = [];
      for (const [kind, handler] of this.handlers) {
        const rows = this.rows(kind, handler);
        let room = handler.limit;
        for (const row of rows) {
          if (room <= 0) break;
          room -= 1;
          tasks.push(this.attempt(kind, handler, row));
        }
      }
      if (!tasks.length) return;
      await Promise.all(tasks);
    }
  }

  /** 反复失败的 kind/行：面板只看这一个查询就知道"哪里卡住了"。 */
  struggling(threshold = 3): { kind: string; key: string; attempts: number; error: string; due: number }[] {
    return (this.store.db
      .prepare("SELECT kind, key, attempts, error, due FROM effect WHERE attempts >= ? ORDER BY attempts DESC, due")
      .all(threshold) as unknown as { kind: string; key: string; attempts: number; error: string; due: number }[]);
  }

  /** 某个 kind 当前到期的行；ordered 的 kind 一次只给一行，且它没跑完就不给后面的。 */
  private rows(kind: string, handler: Handler): Row[] {
    const sql = handler.ordered
      ? "SELECT key, value, seq, generation, attempts, due FROM effect WHERE kind = ? ORDER BY seq LIMIT 1"
      : "SELECT key, value, seq, generation, attempts, due FROM effect WHERE kind = ? AND due <= ? ORDER BY seq LIMIT ?";
    const rows = (handler.ordered
      ? this.store.db.prepare(sql).all(kind)
      : this.store.db.prepare(sql).all(kind, this.now(), handler.limit)) as unknown as Row[];
    return rows.filter((row) => row.due <= this.now());
  }

  /** 跑一行：成功删行（generation 变了就不删），Later 推后不计失败，其他错误退避并记 attempts。 */
  private async attempt(kind: string, handler: Handler, row: Row): Promise<boolean> {
    try {
      await handler.run(JSON.parse(row.value));
      this.store.db
        .prepare("DELETE FROM effect WHERE kind = ? AND key = ? AND generation = ?")
        .run(kind, row.key, row.generation);
      return true;
    } catch (error) {
      if (error instanceof Later) {
        this.store.db
          .prepare("UPDATE effect SET due = ? WHERE kind = ? AND key = ? AND generation = ?")
          .run(this.now() + handler.retry[0], kind, row.key, row.generation);
        return true;
      }
      const attempts = row.attempts + 1;
      // 退避按「这次之前失败过几次」算，与上游一致：第一次失败等 retry[0]，第二次等 2×retry[0]。
      const delay = Math.min(handler.retry[1], handler.retry[0] * 2 ** Math.min(row.attempts, MAX_EXPONENT));
      this.store.db
        .prepare("UPDATE effect SET attempts = ?, error = ?, due = ? WHERE kind = ? AND key = ? AND generation = ?")
        .run(attempts, String(error), this.now() + delay, kind, row.key, row.generation);
      return true;
    }
  }
}
