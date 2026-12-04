/**
 * Collab Board 的落地实现：一条只追加的编号事件流 + 订阅者。
 *
 * 落盘位置：`<agentDir>/collab/<sessionId>.jsonl`。为什么是 JSONL 而不是
 * 一个 JSON 对象：黑板是追加写的，同时可能有 4 个 worker + 若干车队 agent
 * 在写；整文件重写的窗口里崩溃会丢掉全部历史，而 JSONL 最坏只丢最后一行。
 *
 * 内存里只保留最近 BOARD_MAX_ENTRIES 条：sub-agent 一轮可能翻几百条记录，
 * 但没人需要把整个会话的黑板常驻内存。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  BOARD_KINDS,
  BOARD_MAX_AUTHOR_ID_CHARS,
  BOARD_MAX_AUTHOR_NAME_CHARS,
  BOARD_MAX_ENTRIES,
  BOARD_MAX_PAGE,
  BOARD_MAX_REF_CHARS,
  BOARD_MAX_REFS,
  BOARD_MAX_TEXT_CHARS,
  BOARD_MAX_WAIT_MS,
  BOARD_ROLES,
  type BoardAuthor,
  type BoardEntry,
  type BoardKind,
  type BoardPage,
  type BoardQuery,
} from "../contract/domains/board.ts";

export class BoardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BoardError";
  }
}

export interface BoardPostInput {
  author: BoardAuthor;
  kind: BoardKind;
  text: string;
  refs?: string[];
}

export type BoardListener = (entry: BoardEntry) => void;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** 文件名只允许安全字符：sessionId 来自 session header，不能直接当路径用。 */
function safeFileName(sessionId: string): string {
  const cleaned = sessionId
    .replace(/[^A-Za-z0-9._-]/g, "_")
    // 连写的点会被当成"上一级目录"，必须在拼接路径前压平。
    .replace(/\.{2,}/g, "_")
    .replace(/^\.+/, "_")
    .slice(0, 120);
  if (!/^[A-Za-z0-9_-]/.test(cleaned)) throw new BoardError("sessionId is required");
  return cleaned;
}

function sanitizeText(raw: unknown): string {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text) throw new BoardError("text is required");
  if (text.length > BOARD_MAX_TEXT_CHARS) {
    throw new BoardError(`text must be at most ${BOARD_MAX_TEXT_CHARS} characters`);
  }
  return text;
}

function sanitizeAuthor(raw: unknown): BoardAuthor {
  if (!isRecord(raw)) throw new BoardError("author is required");
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!id) throw new BoardError("author.id is required");
  if (id.length > BOARD_MAX_AUTHOR_ID_CHARS) {
    throw new BoardError(`author.id must be at most ${BOARD_MAX_AUTHOR_ID_CHARS} characters`);
  }
  const name = (typeof raw.name === "string" ? raw.name.trim() : "") || id;
  if (name.length > BOARD_MAX_AUTHOR_NAME_CHARS) {
    throw new BoardError(`author.name must be at most ${BOARD_MAX_AUTHOR_NAME_CHARS} characters`);
  }
  const role = (BOARD_ROLES as readonly string[]).includes(String(raw.role))
    ? (raw.role as BoardAuthor["role"])
    : "subagent";
  return { id, name, role };
}

function sanitizeRefs(raw: unknown): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) throw new BoardError("refs must be an array");
  const refs = raw
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, BOARD_MAX_REFS);
  for (const ref of refs) {
    if (ref.length > BOARD_MAX_REF_CHARS) {
      throw new BoardError(`ref must be at most ${BOARD_MAX_REF_CHARS} characters`);
    }
  }
  return refs.length > 0 ? refs : undefined;
}

function sanitizeKind(raw: unknown): BoardKind {
  const kind = String(raw);
  if (!(BOARD_KINDS as readonly string[]).includes(kind)) {
    throw new BoardError(`kind must be one of ${BOARD_KINDS.join(", ")}`);
  }
  return kind as BoardKind;
}

function parseLine(line: string): BoardEntry | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!isRecord(parsed)) return null;
    const seq = typeof parsed.seq === "number" ? parsed.seq : 0;
    if (!Number.isInteger(seq) || seq <= 0) return null;
    return {
      seq,
      at: typeof parsed.at === "number" ? parsed.at : 0,
      author: sanitizeAuthor(parsed.author),
      kind: sanitizeKind(parsed.kind),
      text: sanitizeText(parsed.text),
      refs: sanitizeRefs(parsed.refs),
    };
  } catch {
    // 单行坏数据（半截写入、被外部改坏）不能连累整块黑板。
    return null;
  }
}

export class CollabBoard {
  readonly sessionId: string;
  private readonly file: string;
  private entries: BoardEntry[] = [];
  private nextSeq = 1;
  private loaded = false;
  private readonly listeners = new Set<BoardListener>();

  constructor(options: { sessionId: string; file: string }) {
    this.sessionId = options.sessionId;
    this.file = options.file;
  }

  /** 落盘文件路径（UI / 审计 / 测试要能指向它）。 */
  get path(): string {
    return this.file;
  }

  /** 当前头部 seq。没写过就是 0。 */
  get head(): number {
    this.ensureLoaded();
    return this.nextSeq - 1;
  }

  post(input: BoardPostInput): BoardEntry {
    this.ensureLoaded();
    // 先校验再发号：非法输入不能把 seq 烧掉，否则游标会出现空洞。
    const author = sanitizeAuthor(input.author);
    const kind = sanitizeKind(input.kind);
    const text = sanitizeText(input.text);
    const refs = sanitizeRefs(input.refs);
    const entry: BoardEntry = { seq: this.nextSeq++, at: Date.now(), author, kind, text, refs };
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      appendFileSync(this.file, `${JSON.stringify(entry)}\n`, "utf8");
    } catch (error) {
      // 写盘失败不能把 seq 吞掉：退回去，让调用方看见失败。
      this.nextSeq--;
      throw new BoardError(
        `failed to append board entry: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    this.push(entry);
    return entry;
  }

  read(query: BoardQuery = {}): BoardPage {
    this.ensureLoaded();
    const since = Number.isFinite(query.since) ? Math.max(0, Math.floor(query.since as number)) : 0;
    const limit = Math.min(
      BOARD_MAX_PAGE,
      Math.max(1, Number.isFinite(query.limit) ? Math.floor(query.limit as number) : 50),
    );
    const kind = query.kind ? sanitizeKind(query.kind) : null;
    const authorId = query.authorId?.trim() || null;
    const entries = this.entries.filter(
      (entry) =>
        entry.seq > since &&
        (kind === null || entry.kind === kind) &&
        (authorId === null || entry.author.id === authorId),
    );
    return {
      sessionId: this.sessionId,
      head: this.nextSeq - 1,
      entries: entries.slice(0, limit),
    };
  }

  /**
   * 等到 `since` 之后出现新记录，或者超时。
   *
   * 超时返回空数组，**不抛错**：agent 问「有没有人理我」时，没人理是正常答案。
   */
  waitFor(query: BoardQuery = {}, timeoutMs = 30_000): Promise<BoardEntry[]> {
    const immediate = this.read(query).entries;
    if (immediate.length > 0) return Promise.resolve(immediate);
    const bounded = Math.min(BOARD_MAX_WAIT_MS, Math.max(0, Math.floor(timeoutMs)));
    const since = Number.isFinite(query.since) ? Math.max(0, Math.floor(query.since as number)) : 0;
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value: BoardEntry[]) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.listeners.delete(listener);
        resolve(value);
      };
      const listener: BoardListener = (entry) => {
        if (entry.seq <= since) return;
        const rest = this.read(query).entries;
        if (rest.length > 0) finish(rest);
      };
      const timer = setTimeout(() => finish([]), bounded);
      // Node 下别让挂着的等待把进程钉住（单测与 Host 关停都会命中）。
      (timer as unknown as { unref?: () => void }).unref?.();
      this.listeners.add(listener);
    });
  }

  /** 订阅新记录。返回退订函数；Host 用它把黑板推给 UI 和别的 agent。 */
  subscribe(listener: BoardListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** 只读快照，供 UI 首屏渲染（不触发任何订阅）。 */
  snapshot(limit = 20): BoardPage {
    return this.read({ since: Math.max(0, this.head - limit), limit });
  }

  private push(entry: BoardEntry): void {
    this.entries.push(entry);
    if (this.entries.length > BOARD_MAX_ENTRIES) {
      this.entries.splice(0, this.entries.length - BOARD_MAX_ENTRIES);
    }
    for (const listener of [...this.listeners]) {
      try {
        listener(entry);
      } catch {
        // 订阅者挂了不能影响写入方；下次轮询仍能读到。
      }
    }
  }

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    if (!existsSync(this.file)) return;
    let raw = "";
    try {
      raw = readFileSync(this.file, "utf8");
    } catch {
      return;
    }
    for (const line of raw.split("\n")) {
      const entry = parseLine(line);
      if (!entry) continue;
      this.entries.push(entry);
      if (entry.seq >= this.nextSeq) this.nextSeq = entry.seq + 1;
    }
    if (this.entries.length > BOARD_MAX_ENTRIES) {
      this.entries.splice(0, this.entries.length - BOARD_MAX_ENTRIES);
    }
  }
}

const boards = new Map<string, CollabBoard>();
let rootOverride: string | null = null;

/** 测试钩子：把黑板根目录重定向到临时目录。传 null 恢复默认。 */
export function setCollabBoardRootForTest(root: string | null): void {
  rootOverride = null;
  boards.clear();
  if (root !== null) rootOverride = root;
}

/** 测试钩子：只清内存缓存，不删文件（用于验证「重放」路径）。 */
export function resetCollabBoardsForTest(): void {
  boards.clear();
}

/** `<agentDir>/collab/<sessionId>.jsonl` */
export function collabBoardPath(agentDir: string, sessionId: string): string {
  const root = rootOverride ?? join(agentDir, "collab");
  return join(root, `${safeFileName(sessionId)}.jsonl`);
}

/**
 * 取（或建）某个会话的黑板。
 *
 * 同一个会话在 Host 里只有一个实例 —— 否则 orchestrator 的四个 worker 会各
 * 自持有一份内存副本，seq 撞车、订阅互相看不见，黑板就退化成四个孤岛。
 */
export function getCollabBoard(agentDir: string, sessionId: string): CollabBoard {
  const file = collabBoardPath(agentDir, sessionId);
  const cached = boards.get(file);
  if (cached) return cached;
  const board = new CollabBoard({ sessionId, file });
  boards.set(file, board);
  return board;
}
