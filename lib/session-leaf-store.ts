/**
 * 持久化的「当前 leaf」覆盖记录。
 *
 * 会话 JSONL 是 append-only 树，pi 打开文件时把最后一条 entry 当 leaf；
 * 撤回/切分支只改内存 leaf，Host 重启后撤回的内容会重新冒出来。
 * 这里按 sessionId 记下选中的 leaf 和当时的文件末条 id：只有末条没变
 * （之后没追加新 entry）时覆盖才生效，追加过新消息就自动失效。
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { getAgentDir } from "../agent-host/agent-dir.ts";

export interface SessionLeafRecord {
  /** null = 回到根（第一条消息之前）。 */
  leafId: string | null;
  /** 记录时的文件末条 entry id。 */
  lastEntryId: string | null;
}

function storePath(): string {
  return path.join(getAgentDir(), "piforge-session-leaves.json");
}

function readAll(): Record<string, SessionLeafRecord> {
  try {
    const raw = JSON.parse(readFileSync(storePath(), "utf8")) as unknown;
    return raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, SessionLeafRecord>)
      : {};
  } catch {
    return {};
  }
}

function writeAll(all: Record<string, SessionLeafRecord>): void {
  const file = storePath();
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(all), "utf8");
  renameSync(tmp, file);
}

export function rememberSessionLeaf(
  sessionId: string,
  leafId: string | null,
  lastEntryId: string | null,
): void {
  if (!sessionId) return;
  const all = readAll();
  all[sessionId] = { leafId, lastEntryId };
  writeAll(all);
}

export function forgetSessionLeaf(sessionId: string): void {
  if (!sessionId) return;
  const all = readAll();
  if (!(sessionId in all)) return;
  delete all[sessionId];
  writeAll(all);
}

/**
 * 末条 entry 与记录一致时返回持久化的 leaf（leafId 可为 null = 根）；
 * 无记录或之后追加过新 entry 返回 undefined（按文件默认 leaf）。
 */
export function storedSessionLeaf(
  sessionId: string,
  lastEntryId: string | null,
): { leafId: string | null } | undefined {
  if (!sessionId) return undefined;
  const record = readAll()[sessionId];
  if (!record || record.lastEntryId !== lastEntryId) return undefined;
  return { leafId: record.leafId };
}

export function lastEntryIdOf(entries: readonly unknown[]): string | null {
  const last = entries.length > 0 ? (entries[entries.length - 1] as { id?: string }) : undefined;
  return last?.id ?? null;
}
