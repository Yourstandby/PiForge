/**
 * 同类任务的历史耗时：选机时用来替代「模型瞎估」的那个 estimatedMs。
 *
 * 只按能力标签聚合成一个中位数，不记任务内容——这里存的东西不该能反推出你在做什么。
 * 读失败一律当「没历史」，绝不能因为一个提示性文件把派活整条链路搞挂。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** 每个标签组合留多少条样本：20 条足够算中位，又不至于让文件长胖。 */
export const HISTORY_SAMPLES = 20;
/** 最多记多少个标签组合：超了淘汰最久没更新的。 */
export const HISTORY_MAX_KEYS = 32;

export interface HistoryEntry {
  samples: number[];
  lastOk: boolean;
  updatedAt: number;
}

export type HistoryBook = Record<string, HistoryEntry>;

/** 标签集合 → 键：排序去重，保证 ["build","gpu"] 与 ["gpu","build"] 是同一条历史。 */
export function historyKey(labels: readonly string[]): string {
  const clean = [...new Set(labels.map((label) => label.trim().toLowerCase()).filter(Boolean))].sort();
  return clean.length === 0 ? "*" : clean.join(",");
}

export function historyPath(agentDir: string): string {
  return join(agentDir, "fabric", "history.json");
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[middle] ?? 0)
    : Math.round(((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2);
}

export class FabricHistory {
  private book: HistoryBook | null = null;

  // 注意：这里不用 TS 参数属性——node --test 是 strip-only 模式，参数属性会直接报语法错。
  private readonly agentDir: string;
  private readonly overridePath: string | null;

  constructor(agentDir: string, overridePath?: string) {
    this.agentDir = agentDir;
    this.overridePath = overridePath ?? null;
  }

  private file(): string {
    return this.overridePath ?? historyPath(this.agentDir);
  }

  private read(): HistoryBook {
    if (this.book) return this.book;
    try {
      const file = this.file();
      if (!existsSync(file)) {
        this.book = {};
        return this.book;
      }
      const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
      const book: HistoryBook = {};
      if (raw && typeof raw === "object") {
        for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
          if (!value || typeof value !== "object") continue;
          const entry = value as Record<string, unknown>;
          const samples = Array.isArray(entry.samples)
            ? entry.samples.filter((item): item is number => typeof item === "number" && item >= 0)
            : [];
          book[key] = {
            samples: samples.slice(-HISTORY_SAMPLES),
            lastOk: entry.lastOk === true,
            updatedAt: typeof entry.updatedAt === "number" ? entry.updatedAt : 0,
          };
        }
      }
      this.book = book;
    } catch {
      this.book = {};
    }
    return this.book;
  }

  private write(): void {
    const book = this.read();
    const keys = Object.keys(book);
    if (keys.length > HISTORY_MAX_KEYS) {
      const keep = keys
        .sort((a, b) => (book[b]?.updatedAt ?? 0) - (book[a]?.updatedAt ?? 0))
        .slice(0, HISTORY_MAX_KEYS);
      for (const key of keys) if (!keep.includes(key)) delete book[key];
    }
    try {
      const file = this.file();
      mkdirSync(dirname(file), { recursive: true });
      const temp = `${file}.${process.pid}.tmp`;
      writeFileSync(temp, `${JSON.stringify(book, null, 2)}\n`, "utf8");
      renameSync(temp, file);
    } catch {
      // 写不进去就只在内存里用：提示性数据不值得让派活失败。
    }
  }

  record(labels: readonly string[] | string, durationMs: number, ok: boolean, now = Date.now()): void {
    const key = typeof labels === "string" ? labels : historyKey(labels);
    const book = this.read();
    const current = book[key] ?? { samples: [], lastOk: false, updatedAt: now };
    const samples = [...current.samples, Math.max(0, Math.round(durationMs))].slice(-HISTORY_SAMPLES);
    book[key] = { samples, lastOk: ok, updatedAt: now };
    this.write();
  }

  /** 中位耗时；没有样本返回 null（调用方据此区分「没跑过」与「跑了 0 秒」）。 */
  p50(labels: readonly string[] | string): number | null {
    const key = typeof labels === "string" ? labels : historyKey(labels);
    return median(this.read()[key]?.samples ?? []);
  }

  snapshot(): HistoryBook {
    return { ...this.read() };
  }
}
