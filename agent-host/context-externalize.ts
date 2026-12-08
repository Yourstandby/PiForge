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
import type { SessionManager } from "./sdk-adapter.ts";
import { readStoredText, storeTextCached, textOfContent } from "./content-store.ts";

/** 占位符前缀：既是人读的标记，也是"这条已经外置过"的判据。 */
export const EXTERNALIZED_MARKER = "[pi-externalized";

/**
 * 外置阈值：低于它的工具结果保持原样子。
 *
 * 导出原因：`tool-output-budget.ts` 的 `read` 档必须低于这个值 —— 一过阈值，
 * 模型刚读完的正文就被换成占位符，再改代码时要再读一遍，凭空多一轮往返。
 * 这条关系由 `tool-output-budget.test.ts` 钉住，改任何一边都会红。
 */
export const DEFAULT_EXTERNALIZE_MIN_CHARS = 8_000;
const DEFAULT_MIN_CHARS = DEFAULT_EXTERNALIZE_MIN_CHARS;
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

export function placeholderFor(sha: string, chars: number, file: string): string {
  return `${EXTERNALIZED_MARKER} ${chars} 字符 → ${file}] 原文完整保留在磁盘，需要时用 read 打开该文件。`;
}

export function isExternalizedPlaceholder(text: string): boolean {
  return text.startsWith(EXTERNALIZED_MARKER);
}

export function readExternalized(storeDir: string, sha: string): string | null {
  return readStoredText(storeDir, sha);
}

/**
 * 把历史里体积超阈值的 toolResult 正文外置到磁盘。幂等：已外置的条目（已有 context_edit）
 * 会被跳过，所以可以每轮调用。
 */
/** 跨轮状态：`written` 是已落盘的 sha，避免每轮对每条结果重打 syscall。 */
export interface ExternalizeState {
  written?: Set<string>;
}

export function externalizeToolResults(
  manager: SessionManager,
  options: ExternalizeOptions,
  state?: ExternalizeState,
): ExternalizeResult {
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
    const text = textOfContent(entry.message?.content);
    if (text === null || text.length < minChars || isExternalizedPlaceholder(text)) continue;
    const stored = storeTextCached(options.storeDir, text, state?.written ?? new Set<string>());
    manager.appendContextEdit(entry.id as string, {
      content: [{ type: "text", text: placeholderFor(stored.sha, stored.chars, stored.path) }],
    } as never);
    refs.push({ targetId: entry.id as string, sha: stored.sha, chars: stored.chars, path: stored.path });
    bytes += stored.chars;
  }
  return { refs, bytes };
}
