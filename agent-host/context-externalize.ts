/**
 * 工具结果外置（context paging）。
 *
 * 为什么不是"压缩"：压缩是有损的、摘要不可逆，模型再也拿不到原文。这里是**可寻址的有损投影**
 * —— 原文按 sha256 完整落在磁盘上，历史里的 toolResult 正文被 `context_edit` 换成一个带路径的
 * 占位符，模型需要细节时自己 `read` 回来。能力不降，省下的是"每轮重发几十轮前全文"。
 *
 * 为什么用 `context_edit` 而不是改 message：`appendContextEdit` 是 SDK 的一等公民能力
 * （`session-manager.d.ts:119`），只在投影时替换，不动原始条目 —— 审计与回放都还能看到全文。
 *
 * 前缀稳定性（决定 cacheRead 命中率）：一个条目一旦外置就不再回滚，占位符一旦写出就不变。
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SessionManager } from "./sdk-adapter.ts";

/** 占位符前缀：既是人读的标记，也是"这条已经外置过"的判据。 */
export const EXTERNALIZED_MARKER = "[pi-externalized";

const DEFAULT_MIN_CHARS = 8_000;
const DEFAULT_KEEP_RECENT = 2;
const DEFAULT_MAX_PER_PASS = 32;

export interface ExternalizeOptions {
  /** 落盘目录（通常是 `<sessionDir>/ctx`）。 */
  storeDir: string;
  /** 小于这个字符数的工具结果原样保留。默认 8000。 */
  minChars?: number;
  /** 最近 N 条 toolResult 不动 —— 当前轮的完整结果模型还要用。默认 2。 */
  keepRecent?: number;
  /** 单次最多外置多少条，避免一轮里堆几十次 append。默认 32。 */
  maxPerPass?: number;
}

export interface ExternalizedRef {
  targetId: string;
  sha: string;
  chars: number;
  path: string;
}

export interface ExternalizeResult {
  refs: ExternalizedRef[];
  /** 从历史里移走的字符总数。 */
  bytes: number;
}

interface EntryLike {
  id?: string;
  type?: string;
  targetId?: string;
  message?: { role?: string; content?: unknown };
}

/** 只处理"纯文本"内容：混了图片/其它类型的工具结果不动（外置会丢二进制）。 */
function textOf(content: unknown): string | null {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  const parts = content as Array<{ type?: string; text?: string }>;
  if (parts.some((part) => part.type !== "text")) return null;
  return parts.map((part) => part.text ?? "").join("");
}

export function placeholderFor(sha: string, chars: number, file: string): string {
  return `${EXTERNALIZED_MARKER} ${chars} 字符 → ${file}] 原文完整保留在磁盘，需要时用 read 打开该文件。`;
}

export function isExternalizedPlaceholder(text: string): boolean {
  return text.startsWith(EXTERNALIZED_MARKER);
}

export function readExternalized(storeDir: string, sha: string): string | null {
  const file = join(storeDir, `${sha}.txt`);
  return existsSync(file) ? readFileSync(file, "utf8") : null;
}

/**
 * 把历史里体积超阈值的 toolResult 正文外置到磁盘。幂等：已外置的条目（已有 context_edit）
 * 会被跳过，所以可以每轮调用。
 */
export function externalizeToolResults(manager: SessionManager, options: ExternalizeOptions): ExternalizeResult {
  const minChars = options.minChars ?? DEFAULT_MIN_CHARS;
  const keepRecent = Math.max(0, options.keepRecent ?? DEFAULT_KEEP_RECENT);
  const maxPerPass = Math.max(0, options.maxPerPass ?? DEFAULT_MAX_PER_PASS);
  const branch = manager.getBranch() as unknown as EntryLike[];

  const edited = new Set<string>();
  for (const entry of branch) {
    if (entry.type === "context_edit" && typeof entry.targetId === "string") edited.add(entry.targetId);
  }

  const candidates = branch.filter(
    (entry) =>
      entry.type === "message" &&
      entry.message?.role === "toolResult" &&
      typeof entry.id === "string" &&
      !edited.has(entry.id),
  );
  // 最早的最先外置；最近 keepRecent 条是当前轮的工作集，留着。
  const targets = candidates.slice(0, Math.max(0, candidates.length - keepRecent)).slice(0, maxPerPass);

  const refs: ExternalizedRef[] = [];
  let bytes = 0;
  for (const entry of targets) {
    const text = textOf(entry.message?.content);
    if (text === null || text.length < minChars || isExternalizedPlaceholder(text)) continue;
    const sha = createHash("sha256").update(text).digest("hex").slice(0, 16);
    mkdirSync(options.storeDir, { recursive: true });
    const file = join(options.storeDir, `${sha}.txt`);
    if (!existsSync(file)) writeFileSync(file, text, "utf8");
    manager.appendContextEdit(entry.id as string, {
      content: [{ type: "text", text: placeholderFor(sha, text.length, file) }],
    } as never);
    refs.push({ targetId: entry.id as string, sha, chars: text.length, path: file });
    bytes += text.length;
  }
  return { refs, bytes };
}
