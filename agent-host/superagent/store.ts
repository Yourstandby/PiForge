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
  Repositories,
  Thread,
  Ticket,
  Trigger,
  TriggerDisposition,
} from "../../packages/superagent-core/src/core/index.ts";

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
  };
}

function readOne<T>(db: DatabaseSync, sql: string, ...params: SQLInputValue[]): T | undefined {
  const row = db.prepare(sql).get(...params) as Row | undefined;
  return row ? (JSON.parse(row.value) as T) : undefined;
}

function readAll<T>(db: DatabaseSync, sql: string, ...params: SQLInputValue[]): T[] {
  return (db.prepare(sql).all(...params) as unknown as Row[]).map((row) => JSON.parse(row.value) as T);
}
