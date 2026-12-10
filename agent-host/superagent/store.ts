/**
 * SuperagentStore：域状态的唯一写者（docs/007「Persistence」的移植）。
 *
 * 为什么是单 SQLite 而不是 .pi/*.json：
 *   - 一条命令 = 一个事务。Engine 的所有命令都同步，`atomic()` 直接把 BEGIN/COMMIT 包在外面；
 *   - 崩溃后只靠库就能说清"发生了什么"，不需要 replay 日志；
 *   - 生成列 + 部分索引让每个 pass 只扫还活着的行（open / active）。
 *
 * 与上游的差异（刻意留白，写在 P2 范围内）：
 *   - 没有 schema 版本迁移链：只有 schema 1，升级靠重建（P3 前不会有生产库）。
 *   - 没有 kv / settings / outbox：分别属于设置、提示词与 Channel，P4/P5 再落。
 *   - 时间统一存 `Date#toISOString` 的文本，字典序即时间序（与上游一致）。
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type {
  Decision,
  OutboundMessage,
  Repositories,
  Thread,
  Ticket,
  Trigger,
  TriggerDisposition,
} from "../../packages/superagent-core/src/core/index.ts";
import type { OutboxReceipt } from "./outbox.ts";

/** 当前 schema 版本。只增不减；打开更新的库直接拒绝启动。 */
export const SCHEMA_VERSION = 1;

const DDL = `
PRAGMA journal_mode=WAL;
PRAGMA synchronous=FULL;

CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS trigger (id TEXT PRIMARY KEY, value TEXT NOT NULL, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS disposition (id TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS decision (id TEXT PRIMARY KEY, thread TEXT NOT NULL, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);

-- 每条要发出去的消息一张回执；id 入过库就永不重复入队（幂等）。
CREATE TABLE IF NOT EXISTS outbox (
  id TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  status TEXT NOT NULL,
  reason TEXT
);
CREATE INDEX IF NOT EXISTS outbox_status ON outbox(status) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS thread (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  -- 有排队等 Eval 的 Trigger，或正有一个 Eval 在跑
  active INTEGER GENERATED ALWAYS AS (
    json_array_length(value, '$.pending') > 0 OR json_extract(value, '$.evaluating') IS NOT NULL
  ) VIRTUAL
);

CREATE TABLE IF NOT EXISTS ticket (
  id TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  -- 未结束
  open INTEGER GENERATED ALWAYS AS (json_extract(value, '$.ended') IS NULL) VIRTUAL,
  -- 有未投递的输入，或最新的 Assignment 还是 pending/running
  active INTEGER GENERATED ALWAYS AS (
    json_array_length(value, '$.undelivered') > 0
    OR (
      json_array_length(value, '$.assignments') > 0
      AND json_extract(value, '$.assignments[#-1].state') IN ('pending', 'running')
    )
  ) VIRTUAL
);

CREATE INDEX IF NOT EXISTS trigger_at ON trigger(at);
CREATE INDEX IF NOT EXISTS decision_thread ON decision(thread);
CREATE INDEX IF NOT EXISTS thread_active ON thread(active) WHERE active = 1;
CREATE INDEX IF NOT EXISTS ticket_open ON ticket(open) WHERE open = 1;
CREATE INDEX IF NOT EXISTS ticket_active ON ticket(active) WHERE active = 1;

CREATE TABLE IF NOT EXISTS effect (
  kind TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  seq INTEGER NOT NULL,
  generation INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT NOT NULL DEFAULT '',
  due INTEGER NOT NULL,
  PRIMARY KEY (kind, key)
);
CREATE INDEX IF NOT EXISTS effect_due ON effect(kind, due, seq);
`;

interface Row { value: string }

/** prune 的结果：删了多少条，按表分开（供日志与健康项用）。 */
export interface PruneReport {
  triggers: number;
  dispositions: number;
  decisions: number;
  tickets: number;
  threads: number;
}

export class SuperagentStore implements Repositories {
  readonly db: DatabaseSync;
  private depth = 0;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(DDL);
    const row = this.db.prepare("SELECT value FROM meta WHERE key = 'schema'").get() as Row | undefined;
    const version = row ? Number(row.value) : 0;
    if (version > SCHEMA_VERSION) {
      this.db.close();
      throw new Error(`数据库 schema ${version} 比代码支持的 ${SCHEMA_VERSION} 新，拒绝启动`);
    }
    if (version < SCHEMA_VERSION) {
      this.db.prepare("INSERT INTO meta (key, value) VALUES ('schema', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(String(SCHEMA_VERSION));
    }
  }

  /**
   * 一个事务。Engine 的每条命令都会进来一次；嵌套调用用 SAVEPOINT，
   * 这样某个 part 内部的 atomic 不会把外层事务提前提交掉。
   */
  atomic<T>(work: () => T): T {
    const name = `sp${this.depth}`;
    this.db.exec(this.depth === 0 ? "BEGIN" : `SAVEPOINT ${name}`);
    this.depth += 1;
    try {
      const result = work();
      this.depth -= 1;
      this.db.exec(this.depth === 0 ? "COMMIT" : `RELEASE ${name}`);
      return result;
    } catch (error) {
      this.depth -= 1;
      this.db.exec(this.depth === 0 ? "ROLLBACK" : `ROLLBACK TO ${name}; RELEASE ${name}`);
      throw error;
    }
  }

  close(): void { this.db.close() }

  triggers = {
    get: (id: string): Trigger | undefined =>
      readOne<Trigger>(this.db, "SELECT value FROM trigger WHERE id = ?", id),
    save: (trigger: Trigger): void => {
      this.db.prepare("INSERT INTO trigger (id, value, at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET value = excluded.value, at = excluded.at")
        .run(trigger.id, JSON.stringify(trigger), trigger.at);
    },
    disposition: (id: string): TriggerDisposition | undefined =>
      readOne<TriggerDisposition>(this.db, "SELECT value FROM disposition WHERE id = ?", id),
    saveDisposition: (id: string, value: TriggerDisposition): void => {
      this.db.prepare("INSERT INTO disposition (id, value) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET value = excluded.value")
        .run(id, JSON.stringify(value));
    },
  };

  threads = {
    get: (key: string): Thread | undefined =>
      readOne<Thread>(this.db, "SELECT value FROM thread WHERE key = ?", key),
    save: (thread: Thread): void => {
      this.db.prepare("INSERT INTO thread (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(thread.key, JSON.stringify(thread));
    },
    list: (): Thread[] => readAll<Thread>(this.db, "SELECT value FROM thread ORDER BY key"),
    active: (): Thread[] => readAll<Thread>(this.db, "SELECT value FROM thread WHERE active = 1 ORDER BY key"),
  };

  tickets = {
    get: (id: string): Ticket | undefined =>
      readOne<Ticket>(this.db, "SELECT value FROM ticket WHERE id = ?", id),
    save: (ticket: Ticket): void => {
      this.db.prepare("INSERT INTO ticket (id, value) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET value = excluded.value")
        .run(ticket.id, JSON.stringify(ticket));
    },
    list: (): Ticket[] => readAll<Ticket>(this.db, "SELECT value FROM ticket ORDER BY id"),
    open: (): Ticket[] => readAll<Ticket>(this.db, "SELECT value FROM ticket WHERE open = 1 ORDER BY id"),
    active: (): Ticket[] => readAll<Ticket>(this.db, "SELECT value FROM ticket WHERE active = 1 ORDER BY id"),
  };

  /**
   * 清理旧记录。上游明写着"什么都不删"，所以这一块是 PiForge 侧必须补的：
   * 上生产前不跑它，库会比代码先维护不动。
   *
   * 只删"没有任何活物引用"的记录：
   *   - 老 Trigger：没被任何**未结束**工单引用；
   *   - 老 Decision：不挂在未结束工单上；
   *   - 已结束的工单：结束时间早于 cutoff，并从 Thread 的订阅里摘掉；
   *   - 空 Thread：没有订阅、没有排队、没有在跑的 Eval、也没有工单在跟。
   * 整个过程一个事务，删多少条都返回计数（供健康项/日志用）。
   */
  prune(options: { days?: number; now?: () => string } = {}): PruneReport {
    const days = Math.max(1, options.days ?? 30);
    const now = (options.now ?? (() => new Date().toISOString()))();
    const cutoff = new Date(Date.parse(now) - days * 86_400_000).toISOString();
    return this.atomic(() => {
      const report: PruneReport = { triggers: 0, dispositions: 0, decisions: 0, tickets: 0, threads: 0 };
      const open = this.tickets.open();
      const keepTriggers = new Set<string>();
      const keepDecisions = new Set<string>();
      const keepThreads = new Set<string>();
      for (const ticket of open) {
        keepTriggers.add(ticket.origin.triggerId);
        for (const id of ticket.origin.triggerIds) keepTriggers.add(id);
        for (const input of ticket.inputs) if (input.kind === "trigger") keepTriggers.add(input.triggerId);
        if (ticket.decisionId) keepDecisions.add(ticket.decisionId);
        for (const follow of ticket.follows ?? []) keepThreads.add(follow.thread);
      }

      // 1. 老 Trigger（连同它的 disposition）
      for (const row of this.db.prepare("SELECT id FROM trigger WHERE at < ?").all(cutoff) as unknown as { id: string }[]) {
        if (keepTriggers.has(row.id)) continue;
        this.db.prepare("DELETE FROM trigger WHERE id = ?").run(row.id);
        this.db.prepare("DELETE FROM disposition WHERE id = ?").run(row.id);
        report.triggers += 1;
      }
      // 2. 没有 Trigger 的 disposition（历史遗留/半条记录）
      report.dispositions = Number(
        (this.db.prepare("DELETE FROM disposition WHERE id NOT IN (SELECT id FROM trigger)").run().changes ?? 0) as number,
      );
      // 3. 老 Decision
      for (const row of this.db.prepare("SELECT id, value FROM decision").all() as unknown as { id: string; value: string }[]) {
        if (keepDecisions.has(row.id)) continue;
        const at = String((JSON.parse(row.value) as { at?: string }).at ?? "");
        if (at >= cutoff) continue;
        this.db.prepare("DELETE FROM decision WHERE id = ?").run(row.id);
        report.decisions += 1;
      }
      // 4. 早就结束的工单：先从线程订阅里摘掉，再删
      const endedIds = new Set<string>();
      for (const row of this.db.prepare("SELECT id, value FROM ticket WHERE open = 0").all() as unknown as { id: string; value: string }[]) {
        const ticket = JSON.parse(row.value) as Ticket;
        if ((ticket.ended?.at ?? "") >= cutoff) continue;
        endedIds.add(row.id);
        this.db.prepare("DELETE FROM ticket WHERE id = ?").run(row.id);
        report.tickets += 1;
      }
      // 5. 空 Thread
      for (const row of this.db.prepare("SELECT key, value FROM thread WHERE active = 0").all() as unknown as { key: string; value: string }[]) {
        const thread = JSON.parse(row.value) as Thread;
        const subscriptions = thread.subscriptions.filter((id) => !endedIds.has(id) && this.tickets.get(id));
        const context = thread.context?.filter((id) => subscriptions.includes(id));
        const changed = subscriptions.length !== thread.subscriptions.length;
        const empty = !subscriptions.length && !thread.pending.length && !thread.evaluating;
        const stale = (thread.lastAt ?? thread.createdAt) < cutoff;
        const followed = keepThreads.has(thread.key);
        // 刚摘掉死订阅：先把干净版本存回去，删不删留给下一轮判（避免同一轮里"摘完就删"丢掉上下文）。
        if (changed) {
          this.threads.save({ ...thread, subscriptions, ...(context?.length ? { context } : { context: undefined }) });
          continue;
        }
        if (empty && stale && !followed) {
          this.db.prepare("DELETE FROM thread WHERE key = ?").run(thread.key);
          report.threads += 1;
        }
      }
      return report;
    });
  }

  /** 消息回执：谁发出去了、谁被丢弃（丢弃也要留原因，供面板与对账）。 */
  receipts = {
    get: (id: string): OutboxReceipt | undefined => {
      const row = this.db.prepare("SELECT id, value, status, reason FROM outbox WHERE id = ?").get(id) as
        | { id: string; value: string; status: string; reason: string | null }
        | undefined;
      if (!row) return undefined;
      return {
        id: row.id,
        message: JSON.parse(row.value) as OutboundMessage,
        status: row.status as "pending" | "sent" | "dropped",
        ...(row.reason ? { reason: row.reason } : {}),
      };
    },
    put: (receipt: OutboxReceipt): void => {
      this.db
        .prepare("INSERT INTO outbox (id, value, status, reason) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status = excluded.status, reason = excluded.reason")
        .run(receipt.id, JSON.stringify(receipt.message), receipt.status, receipt.reason ?? null);
    },
    /** 被丢弃的消息（会话没了、被撤回）：面板要看得见"哪句话没说出口、为什么"。 */
    dropped: (limit = 100): OutboxReceipt[] =>
      (this.db.prepare("SELECT id, value, status, reason FROM outbox WHERE status = 'dropped' ORDER BY rowid DESC LIMIT ?").all(limit) as unknown as
        { id: string; value: string; status: string; reason: string | null }[])
        .map((row) => ({ id: row.id, message: JSON.parse(row.value) as OutboundMessage, status: "dropped" as const, ...(row.reason ? { reason: row.reason } : {}) })),
    /** 该工单在该会话上还没发出去的消息（按入队顺序），用于"先说的先到"。 */
    pending: (ticketId: string): OutboxReceipt[] =>
      (this.db.prepare("SELECT id, value, status, reason FROM outbox WHERE status = 'pending' ORDER BY rowid").all() as unknown as
        { id: string; value: string; status: string; reason: string | null }[])
        .map((row) => ({ id: row.id, message: JSON.parse(row.value) as OutboundMessage, status: "pending" as const }))
        .filter((receipt) => receipt.message.ticketId === ticketId),
  };

  /** 无类型的键值记录：Source 的读位置、显示名等"不属于域"的东西。 */
  kv = {
    get: (key: string): string | undefined => {
      const row = this.db.prepare("SELECT value FROM kv WHERE key = ?").get(key) as { value: string } | undefined;
      return row?.value;
    },
    set: (key: string, value: string): void => {
      this.db.prepare("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
    },
    delete: (key: string): void => {
      this.db.prepare("DELETE FROM kv WHERE key = ?").run(key);
    },
    keys: (): string[] =>
      (this.db.prepare("SELECT key FROM kv ORDER BY key").all() as unknown as { key: string }[]).map((row) => row.key),
  };

  decisions = {
    get: (id: string): Decision | undefined =>
      readOne<Decision>(this.db, "SELECT value FROM decision WHERE id = ?", id),
    save: (decision: Decision): void => {
      this.db.prepare("INSERT INTO decision (id, thread, value) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET value = excluded.value")
        .run(decision.id, decision.threadKey, JSON.stringify(decision));
    },
    byThread: (key: string): Decision[] =>
      readAll<Decision>(this.db, "SELECT value FROM decision WHERE thread = ? ORDER BY id", key),
    /** 全部决定，最新的在前（面板的 would_accept 列表只读这个）。 */
    list: (limit = 200): Decision[] =>
      readAll<Decision>(this.db, "SELECT value FROM decision ORDER BY rowid DESC LIMIT ?", limit),
  };
}

function readOne<T>(db: DatabaseSync, sql: string, ...params: SQLInputValue[]): T | undefined {
  const row = db.prepare(sql).get(...params) as Row | undefined;
  return row ? (JSON.parse(row.value) as T) : undefined;
}

function readAll<T>(db: DatabaseSync, sql: string, ...params: SQLInputValue[]): T[] {
  return (db.prepare(sql).all(...params) as unknown as Row[]).map((row) => JSON.parse(row.value) as T);
}
