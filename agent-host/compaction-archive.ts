/**
 * 压缩档案：把「即将被丢弃」的工具结果原文先落到磁盘，再在压缩摘要里留一份可寻址索引。
 *
 * 为什么这比 `context_edit` 更省内存：`context_edit` 只在投影时替换，原 message 还在 branch
 * 里；而这里处理的条目**马上会被 compaction 丢弃**，丢弃后 JS 侧不再持有 —— 内存真的降。
 *
 * 为什么能力不降：摘要里给的是 `路径 + 字符数 + 首行预览`，模型需要细节时按路径 `read` 回来。
 * 自然语言摘要丢的是"具体内容"，索引丢的只是"在内存里"这件事。
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { MessageLike } from "./compaction-plan.ts";

const DEFAULT_MIN_CHARS = 2_000;
const DEFAULT_MAX_ENTRIES = 40;
const PREVIEW_CHARS = 100;

export interface ArchiveEntry {
  sha: string;
  chars: number;
  /** `toolName` 之类的来源标记；拿不到就是 null。 */
  toolName: string | null;
  path: string;
  /** 首行预览，已压成单行。 */
  preview: string;
}

export interface ArchiveResult {
  entries: ArchiveEntry[];
  bytes: number;
}

export interface ArchiveOptions {
  storeDir: string;
  minChars?: number;
  maxEntries?: number;
}

function textOf(content: unknown): string | null {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  const parts = content as Array<{ type?: string; text?: string }>;
  if (parts.some((part) => part.type !== "text")) return null;
  return parts.map((part) => part.text ?? "").join("");
}

function previewOf(text: string): string {
  const firstLine = text.split("\n").map((line) => line.trim()).find((line) => line.length > 0) ?? "";
  return firstLine.length > PREVIEW_CHARS ? `${firstLine.slice(0, PREVIEW_CHARS)}…` : firstLine;
}

function isToolResult(message: MessageLike): boolean {
  const role = (message as { role?: string }).role;
  return role === "toolResult" || role === "tool";
}

/**
 * 归档一组即将被丢弃的消息。同一份正文按 sha 去重（多个 agent 读到同样内容时天然共享）。
 */
export function archiveMessages(messages: readonly MessageLike[], options: ArchiveOptions): ArchiveResult {
  const minChars = options.minChars ?? DEFAULT_MIN_CHARS;
  const maxEntries = Math.max(0, options.maxEntries ?? DEFAULT_MAX_ENTRIES);
  const entries: ArchiveEntry[] = [];
  let bytes = 0;
  for (const message of messages) {
    if (entries.length >= maxEntries) break;
    if (!isToolResult(message)) continue;
    const text = textOf((message as { content?: unknown }).content);
    if (text === null || text.length < minChars) continue;
    const sha = createHash("sha256").update(text).digest("hex").slice(0, 16);
    mkdirSync(options.storeDir, { recursive: true });
    const file = join(options.storeDir, `${sha}.txt`);
    if (!existsSync(file)) writeFileSync(file, text, "utf8");
    entries.push({
      sha,
      chars: text.length,
      toolName: (message as { toolName?: string }).toolName ?? null,
      path: file,
      preview: previewOf(text),
    });
    bytes += text.length;
  }
  return { entries, bytes };
}

/** 渲染成摘要末尾的一段。空索引返回空串（不要往摘要里塞空标题）。 */
export function renderArchiveSection(entries: readonly ArchiveEntry[]): string {
  if (entries.length === 0) return "";
  const lines = entries.map((entry) => {
    const label = entry.toolName ?? "tool";
    const line = `- ${label} · ${entry.chars} 字符 · \`${entry.path}\``;
    return entry.preview ? `${line}\n  > ${entry.preview}` : line;
  });
  return [
    "## 可寻址档案（已压缩掉的工具输出全文）",
    "下面这些输出不在上下文里了，原文完整保存在磁盘。需要细节时用 read 打开对应路径，不要凭猜测复述。",
    ...lines,
  ].join("\n");
}
