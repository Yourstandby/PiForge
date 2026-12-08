/**
 * Collab Board 的落地实现：一条只追加的编号事件流 + 订阅者。
 *
 * 落盘位置：`<agentDir>/collab/<sessionId>.jsonl`。为什么是 JSONL 而不是
 * 一个 JSON 对象：黑板是追加写的，同时可能有 4 个 worker + 若干舰队 agent
 * 在写；整文件重写的窗口里崩溃会丢掉全部历史，而 JSONL 最坏只丢最后一行。
 *
 * 性能前提（v0.13.0 后的第二轮实测，见 scripts/bench-collab-board.mjs）：
 *   1. **只读尾部**。启动时从文件末尾按 64 KiB 倒着读，凑够 MAX_ENTRIES 行就停；
 *      100k 行的黑板冷启动从「整文件 JSON.parse」降到「只解析尾部 500 行」。
 *   2. **写句柄常开**。每条记录都 open/close 一次在 Windows 上要 20–40 µs，
 *      常开句柄后 10 万条写入少掉九成的系统调用。
 *   3. **seq 二分 + 向前扫描**。read(since) 不再 filter 整个数组；seq 单调，
 *      先二分开头再扫到 limit 就停，热路径零中间数组。
 *   4. **环形缓冲**。内存只留最近 BOARD_MAX_ENTRIES 条，超出用 `start` 游标推进，
 *      死区攒到 512 条且超过一半时才整体 slice —— 摊还 O(1)，不是每条 splice。
 */
import { closeSync, fstatSync, mkdirSync, openSync, readSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  BOARD_KINDS,
  BOARD_MAX_ASSIGN,
  BOARD_MAX_ASSIGN_FILES,
  BOARD_MAX_ASSIGN_SEAT_CHARS,
  BOARD_MAX_ASSIGN_TASK_CHARS,
  BOARD_MAX_ATTACHMENTS,
  BOARD_MAX_AUTHOR_ID_CHARS,
  BOARD_MAX_AUTHOR_NAME_CHARS,
  BOARD_DEFAULT_LEASE_MS,
  BOARD_MAX_ENTRIES,
  BOARD_MAX_LEASE_FILES,
  BOARD_MAX_LEASE_MS,
  BOARD_MAX_PAGE,
  BOARD_MIN_LEASE_MS,
  BOARD_MAX_REF_CHARS,
  BOARD_MAX_REFS,
  BOARD_MAX_TEXT_CHARS,
  BOARD_MAX_SUMMARY_CHARS,
  BOARD_MAX_WAIT_MS,
  BOARD_ROLES,
  type BoardAssignment,
  type BoardAttachment,
  type BoardAuthor,
  type BoardEntry,
  type BoardLease,
  type BoardKind,
  type BoardPage,
  type BoardQuery,
} from "../contract/domains/board.ts";
import { checkAssignContract, describeViolations } from "../lib/collab/contract.ts";
import { claimTtl, foldLeases, leaseConflicts, readLease } from "../lib/collab/lease.ts";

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
  /** 一句话汇报（≤BOARD_MAX_SUMMARY_CHARS）。缺省时读者从 text 里截。 */
  summary?: string;
  /** 全文：抽屉里展开看。缺省时 text 就是全文。 */
  detail?: string;
  refs?: string[];
  /** 人贴进来���图片/文件（只存路径，不存内容）。 */
  attachments?: unknown;
  /** 派活明细：谁做什么。缺省不带 —— 叙事记录不需要它。 */
  assign?: unknown;
  /**
   * 文件租约：只挂在 kind="claim" 上。写入口会拿它和当前占用表比对，
   * 冲突直接抛 BoardError —— 让冲突在**写之前**暴露，而不是合并时爆炸。
   */
  lease?: unknown;
  /**
   * 显式抢锁：目标文件当前处于 stalled（租约过期）时才允许接手。
   * 不带它 = 拒绝；带了但没人 stalled = 也拒绝（防止把"抢"当常规手段）。
   */
  steal?: unknown;
}

export type BoardListener = (entry: BoardEntry) => void;

/** 倒读块大小：一个块够解析 ~300 条记录，最坏多读一次。 */
const TAIL_CHUNK_BYTES = 64 * 1024;
/** 死区攒到这个数目才考虑整体压缩，避免每条记录都 splice。 */
const COMPACT_MIN_DEAD = 512;
const NEWLINE = 0x0a;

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

function sanitizeText(raw: unknown, label = "text"): string {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text) {
    /* detail 是可选的：没写就是没有全文，不该当成"缺 text"报错。 */
    if (label !== "text") return "";
    throw new BoardError("text is required");
  }
  if (text.length > BOARD_MAX_TEXT_CHARS) {
    throw new BoardError(`${label} must be at most ${BOARD_MAX_TEXT_CHARS} characters`);
  }
  return text;
}

/**
 * 一句话汇报：写方（模型）负责提炼，这里只挡长度和编码。
 * 超长不静默截断 —— 截出来的半句话比没有更糟，让它显式失败，写方重写。
 */
function sanitizeSummary(raw: unknown): string {
  if (raw === undefined || raw === null) return "";
  const summary = typeof raw === "string" ? raw.trim() : "";
  if (!summary) return "";
  assertDecodable("summary", summary);
  if (summary.length > BOARD_MAX_SUMMARY_CHARS) {
    throw new BoardError(`summary must be at most ${BOARD_MAX_SUMMARY_CHARS} characters`);
  }
  return summary;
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

/**
 * 派活明细。刻意严格：seat/task 缺一不可，任何一条不合法就整条记录报错 ——
 * 半截分配比没有分配更糟（读者会以为那是全部）。
 */
/**
 * 附件校验：只接受 {kind, path, name, size} 四个字段，路径必须有界且不许跳出仓库，
 * 数量上限 BOARD_MAX_ATTACHMENTS。图片与文件走同一套 —— 渲染差异在 UI 侧。
 */
function sanitizeAttachments(raw: unknown): BoardAttachment[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) throw new BoardError("attachments must be an array");
  if (raw.length === 0) return undefined;
  if (raw.length > BOARD_MAX_ATTACHMENTS) {
    throw new BoardError("attachments must be at most " + BOARD_MAX_ATTACHMENTS);
  }
  const out: BoardAttachment[] = [];
  for (const item of raw) {
    const record = item as Record<string, unknown> | null;
    const path = typeof record?.path === "string" ? record.path.trim() : "";
    if (!path) throw new BoardError("attachment.path is required");
    if (path.includes("..")) throw new BoardError("attachment.path must stay inside the workspace");
    const kind = record?.kind === "image" ? "image" : "file";
    const name = typeof record?.name === "string" && record.name.trim() ? record.name.trim().slice(0, 200) : path.split(/[\\/]/).pop() ?? path;
    const size = typeof record?.size === "number" && Number.isFinite(record.size) ? Math.max(0, Math.floor(record.size)) : undefined;
    out.push({ kind, path: path.slice(0, 500), name, ...(size === undefined ? {} : { size }) });
  }
  return out;
}

/**
 * 派活契约的写入口校验。
 *
 * 与 sanitizeAssign 分工：那个只管「字段形状对不对」，这里管「几条分工之间
 * 自相矛盾吗」。合并成一条会让错误信息含糊（「assign 不合法」到底是哪一种），
 * 而且形状校验必须逐条做，契约校验必须整体看 —— 两种遍历不该挤在一个循环里。
 */
function assertAssignContract(assign: BoardAssignment[]): void {
  const violations = checkAssignContract(assign);
  if (violations.length === 0) return;
  throw new BoardError("assign contract violation: " + describeViolations(violations));
}

function sanitizeAssign(raw: unknown): BoardAssignment[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) throw new BoardError("assign must be an array");
  if (raw.length === 0) return undefined;
  if (raw.length > BOARD_MAX_ASSIGN) {
    throw new BoardError(`assign must be at most ${BOARD_MAX_ASSIGN} items`);
  }
  const items = raw.map((item, index) => {
    if (!isRecord(item)) throw new BoardError(`assign[${index}] must be an object`);
    const seat = typeof item.seat === "string" ? item.seat.trim() : "";
    const task = typeof item.task === "string" ? item.task.trim() : "";
    if (!seat) throw new BoardError(`assign[${index}].seat is required`);
    if (!task) throw new BoardError(`assign[${index}].task is required`);
    if (seat.length > BOARD_MAX_ASSIGN_SEAT_CHARS) {
      throw new BoardError(`assign[${index}].seat must be at most ${BOARD_MAX_ASSIGN_SEAT_CHARS} characters`);
    }
    if (task.length > BOARD_MAX_ASSIGN_TASK_CHARS) {
      throw new BoardError(`assign[${index}].task must be at most ${BOARD_MAX_ASSIGN_TASK_CHARS} characters`);
    }
    const files = Array.isArray(item.files)
      ? item.files
          .filter((file): file is string => typeof file === "string")
          .map((file) => file.trim())
          .filter(Boolean)
          .slice(0, BOARD_MAX_ASSIGN_FILES)
      : [];
    return { seat, task, ...(files.length > 0 ? { files } : {}) } satisfies BoardAssignment;
  });
  /* 形状都对了才看契约：免得一条畸形记录把真正的冲突挤掉。 */
  assertAssignContract(items);
  return items;
}

/**
 * 租约校验：写入口的唯一闸门。
 *
 * 刻意严格（与 assign 同一条理由：半截租约比没有租约更糟 —— 读者会以为
 * 这几个文件有人管）。但有一处**只放宽不报错**：ttl 非法时落缺省而不是
 * 拒绝，因为租约是基础设施，不该让一次参数手误把整条投稿打回。
 *
 * holderId 强制等于 author.id：租约不可转让，也不许替别人占文件。
 */
function sanitizeLease(
  raw: unknown,
  holder: BoardAuthor,
  kind: BoardKind,
  now: number,
  steal: boolean,
): BoardLease | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isRecord(raw)) throw new BoardError("lease must be an object");
  if (kind !== "claim") {
    throw new BoardError('lease is only allowed on kind="claim" records');
  }
  const files = Array.isArray(raw.files)
    ? raw.files
        .filter((file): file is string => typeof file === "string")
        .map((file) => file.trim())
        .filter(Boolean)
    : [];
  if (files.length === 0) throw new BoardError("lease.files is required and must not be empty");
  if (files.length > BOARD_MAX_LEASE_FILES) {
    throw new BoardError("lease.files must be at most " + BOARD_MAX_LEASE_FILES + " items");
  }
  for (const file of files) {
    /* 租约是路径级的：绝对路径 / 跳出仓库 / 目录通配都没有可判定的意义。 */
    if (file.includes("..")) throw new BoardError("lease.files must stay inside the workspace");
    if (/^[/\\]|^[A-Za-z]:/.test(file)) throw new BoardError("lease.files must be relative paths");
    if (file.length > BOARD_MAX_REF_CHARS) {
      throw new BoardError("lease.files entries must be at most " + BOARD_MAX_REF_CHARS + " characters");
    }
  }
  const state = raw.state === "released" ? "released" : "held";
  const ttl = claimTtl(raw.ttl, BOARD_MIN_LEASE_MS, BOARD_MAX_LEASE_MS, BOARD_DEFAULT_LEASE_MS);
  return {
    files,
    holderId: holder.id,
    holderName: holder.name,
    /* 发号之后才知道自己的 seq：post 里补上，不在这里猜。 */
    acquiredSeq: 0,
    acquiredAt: now,
    expiresAt: now + ttl,
    state,
    ...(steal ? { steal: true as const } : {}),
  };
}

function sanitizeKind(raw: unknown): BoardKind {
  const kind = String(raw);
  if (!(BOARD_KINDS as readonly string[]).includes(kind)) {
    throw new BoardError(`kind must be one of ${BOARD_KINDS.join(", ")}`);
  }
  return kind as BoardKind;
}

/** 回放时的宽容解析：形状不对的分配当没有 —— 半张卡片比没有卡片更误导人。 */
function readAssign(raw: unknown): BoardAssignment[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const items: BoardAssignment[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const seat = typeof item.seat === "string" ? item.seat.trim() : "";
    const task = typeof item.task === "string" ? item.task.trim() : "";
    if (!seat || !task) continue;
    const files = Array.isArray(item.files)
      ? item.files.filter((file): file is string => typeof file === "string" && file.trim() !== "")
      : [];
    items.push({ seat, task, ...(files.length > 0 ? { files } : {}) });
  }
  return items.length > 0 ? items : undefined;
}

/** 回放时的宽容解析：形状不对的附件跳过 —— 但不能整条记录连带图片路径一起丢。 */
function readAttachments(raw: unknown): BoardAttachment[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const items: BoardAttachment[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const path = typeof item.path === "string" ? item.path.trim() : "";
    if (!path) continue;
    const size = typeof item.size === "number" && Number.isFinite(item.size) ? item.size : undefined;
    items.push({
      kind: item.kind === "image" ? "image" : "file",
      path,
      name: typeof item.name === "string" && item.name ? item.name : path.split(/[\\/]/).pop() ?? path,
      ...(size === undefined ? {} : { size }),
    });
  }
  return items.length > 0 ? items : undefined;
}

/** 反序列化不做长度校验：写入口已经校验过，重放时再校验一遍纯属白花时间。 */
function parseLine(line: string): BoardEntry | null {
  if (line.charCodeAt(0) !== 0x7b) return null; // 不以 '{' 开头的一定不是合法记录
  try {
    const parsed = JSON.parse(line) as unknown;
    if (!isRecord(parsed)) return null;
    const seq = parsed.seq;
    if (typeof seq !== "number" || !Number.isInteger(seq) || seq <= 0) return null;
    const author = parsed.author;
    if (!isRecord(author)) return null;
    if (typeof author.id !== "string" || !author.id) return null;
    const kind = parsed.kind;
    if (typeof kind !== "string" || !(BOARD_KINDS as readonly string[]).includes(kind)) return null;
    const text = parsed.text;
    if (typeof text !== "string" || !text) return null;
    const refs = Array.isArray(parsed.refs)
      ? (parsed.refs.filter((item) => typeof item === "string") as string[])
      : undefined;
    const assign = readAssign(parsed.assign);
    /* 附件必须一起回放：漏了它，Host 一重启缩略图就消失、模型读板也拿不到路径，
       看起来就是"图存了，但谁都不认"。 */
    const attachments = readAttachments(parsed.attachments);
    /* 租约必须回放：漏了它，Host 一重启文件锁全部消失，冲突判定退化成空。 */
    const lease = readLease(parsed.lease);
    return {
      seq,
      at: typeof parsed.at === "number" ? parsed.at : 0,
      author: {
        id: author.id,
        name: typeof author.name === "string" && author.name ? author.name : author.id,
        role: (BOARD_ROLES as readonly string[]).includes(String(author.role))
          ? (author.role as BoardAuthor["role"])
          : "subagent",
      },
      kind: kind as BoardKind,
      text,
      ...(refs && refs.length > 0 ? { refs } : {}),
      ...(attachments ? { attachments } : {}),
      ...(assign ? { assign } : {}),
      ...(lease ? { lease } : {}),
    };
  } catch {
    // 半截写入 / 被外部改坏的单行：跳过，不能连累整块黑板。
    return null;
  }
}

export class CollabBoard {
  readonly sessionId: string;
  private readonly file: string;
  /** 环形缓冲：`[start, entries.length)` 是有效区。 */
  private entries: BoardEntry[] = [];
  private start = 0;
  private nextSeq = 1;
  private loaded = false;
  private fd: number | null = null;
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

  /** 内存里当前可读条数（环形缓冲 live 区）。 */
  get size(): number {
    this.ensureLoaded();
    return this.entries.length - this.start;
  }

  post(input: BoardPostInput): BoardEntry {
    this.ensureLoaded();
    // 先校验再发号：非法输入不能把 seq 烧掉，否则游标会出现空洞。
    const author = sanitizeAuthor(input.author);
    const kind = sanitizeKind(input.kind);
    const text = sanitizeText(input.text);
    assertDecodable("text", text);
    const summary = sanitizeSummary(input.summary);
    const detail = sanitizeText(input.detail, "detail");
    const refs = sanitizeRefs(input.refs);
    const attachments = sanitizeAttachments(input.attachments);
    const assign = sanitizeAssign(input.assign);
    /**
     * 租约冲突：**在发号之前**拒绝，所以失败不烧 seq。
     *
     * 折叠只看内存里现有的记录（环形缓冲最近 500 条就够：更早的租约必然已过期，
     * 过期会转 stalled，而 stalled 同样会被判定出来 —— 见 lib/collab/lease.ts）。
     */
    const now = Date.now();
    const steal = input.steal === true;
    const lease = sanitizeLease(input.lease, author, kind, now, steal);
    if (lease && lease.state === "held") {
      const fold = foldLeases(this.entries.slice(this.start), now);
      const conflicts = leaseConflicts(fold, lease.files, lease.holderId);
      /* steal 只对 stalled 有效：占用中的文件，抢锁也拒（否则红线形同虚设）。 */
      const blocking = steal ? conflicts.filter((item) => !item.stalled) : conflicts;
      if (blocking.length > 0) {
        const detail = blocking
          .map((item) => {
            const state = item.stalled ? "已过期，可显式 steal" : "占用中";
            return item.path + " ← " + item.holderName + "（" + state + "）";
          })
          .join("；");
        throw new BoardError((steal ? "steal rejected: " : "lease conflict: ") + detail);
      }
    }
    const entry: BoardEntry = {
      seq: this.nextSeq++,
      at: now,
      author,
      kind,
      text,
      ...(summary ? { summary } : {}),
      ...(detail ? { detail } : {}),
      refs,
      ...(attachments ? { attachments } : {}),
      ...(assign ? { assign } : {}),
      /* acquiredSeq 在发号之后才确定：写在自己这条记录上，释放/过期靠它定位。 */
      ...(lease ? { lease: { ...lease, acquiredSeq: this.nextSeq - 1 } } : {}),
    };
    let line = "";
    try {
      line = `${JSON.stringify(entry)}\n`;
    } catch (error) {
      this.nextSeq--;
      throw new BoardError(`failed to serialize board entry: ${String(error)}`);
    }
    try {
      // 直接写字符串：省掉每条记录的 Buffer 分配（writeSync 内部本就按 UTF-8 编码）。
      writeSync(this.appendFd(), line, null, "utf8");
    } catch (error) {
      // 写盘失败不能把 seq 吞掉：退回去，让调用方看见失败。
      this.nextSeq--;
      this.closeFd();
      throw new BoardError(
        `failed to append board entry: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    this.appendLive(entry);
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
    const out: BoardEntry[] = [];
    for (let index = this.firstIndexAfter(since); index < this.entries.length; index++) {
      const entry = this.entries[index];
      if (kind !== null && entry.kind !== kind) continue;
      if (authorId !== null && entry.author.id !== authorId) continue;
      out.push(entry);
      if (out.length >= limit) break;
    }
    return { sessionId: this.sessionId, head: this.nextSeq - 1, entries: out };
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
        // 先用 O(1) 的 seq 判断挡掉绝大多数无关写入，再走一次分页读取。
        if (entry.seq <= since) return;
        if (query.kind && entry.kind !== query.kind) return;
        if (query.authorId && entry.author.id !== query.authorId) return;
        finish(this.read(query).entries);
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

  /** 释放常开的追加句柄。Host 关停 / 测试清理时调用；之后还能继续 post。 */
  close(): void {
    this.closeFd();
  }

  private appendFd(): number {
    if (this.fd === null) {
      // 'a' 打开一次，之后每条记录只做一次 write —— 不再 open/close。
      mkdirSync(dirname(this.file), { recursive: true });
      this.fd = openSync(this.file, "a");
    }
    return this.fd;
  }

  private closeFd(): void {
    if (this.fd === null) return;
    try {
      closeSync(this.fd);
    } catch {
      // 已经关掉的句柄不算错误。
    }
    this.fd = null;
  }

  private appendLive(entry: BoardEntry): void {
    this.entries.push(entry);
    while (this.entries.length - this.start > BOARD_MAX_ENTRIES) {
      this.start++;
      const dead = this.start;
      const live = this.entries.length - this.start;
      if (dead >= COMPACT_MIN_DEAD && dead >= live) {
        this.entries = this.entries.slice(this.start);
        this.start = 0;
      }
    }
    // 没有任何订阅者时（最常见）直接返回：不为空集合每写一条就拷一次数组。
    if (this.listeners.size === 0) return;
    for (const listener of this.listeners) {
      try {
        listener(entry);
      } catch {
        // 订阅者挂了不能影响写入方；下次轮询仍能读到。
      }
    }
  }

  /** 二分找第一条 seq > since 的记录下标（有效区已按 seq 升序）。 */
  private firstIndexAfter(since: number): number {
    let low = this.start;
    let high = this.entries.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (this.entries[mid].seq <= since) low = mid + 1;
      else high = mid;
    }
    return low;
  }

  /**
   * 只读文件尾部：凑够 BOARD_MAX_ENTRIES + 1 个换行就停。
   *
   * 这里不做「整个文件读进来再 split」——那是 100k 行黑板的 100ms 级开销，
   * 而 Host 每次建会话都要走一遍。
   */
  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    // 不做 existsSync 预检：白多一次 stat，open 失败在外层统一兜住。
    let tail: { text: string; reachedStart: boolean } | null = null;
    try {
      tail = this.readTail();
    } catch {
      return;
    }
    if (!tail || !tail.text) return;
    // 崩溃可能留下没有换行结尾的半截记录：先补一个换行把它隔离成独立坏行，
    // 否则下一次 post 会直接接在它后面，把**新记录**写坏。
    if (!tail.text.endsWith("\n")) {
      try {
        writeSync(this.appendFd(), "\n", null, "utf8");
      } catch {
        // 补不上也不阻塞读取：代价只是下一次写入丢一条。
      }
    }
    const lines = tail.text.split("\n");
    // 倒读没到文件头时，第一行一定是半截，丢掉（否则会解析出一条假记录）。
    const scanFrom = tail.reachedStart ? 0 : 1;
    const parsed: BoardEntry[] = [];
    for (let index = scanFrom; index < lines.length; index++) {
      const entry = parseLine(lines[index]);
      if (!entry) continue;
      parsed.push(entry);
      if (entry.seq >= this.nextSeq) this.nextSeq = entry.seq + 1;
    }
    // 只保留最后 MAX_ENTRIES 条：磁盘全量留给审计与回放。
    const keepFrom = Math.max(0, parsed.length - BOARD_MAX_ENTRIES);
    for (let index = keepFrom; index < parsed.length; index++) this.entries.push(parsed[index]);
  }

  private readTail(): { text: string; reachedStart: boolean } {
    const fd = openSync(this.file, "r");
    try {
      const size = fstatSync(fd).size;
      if (size === 0) return { text: "", reachedStart: true };
      const chunks: Buffer[] = [];
      let position = size;
      let newlines = 0;
      while (position > 0 && newlines <= BOARD_MAX_ENTRIES) {
        const length = Math.min(TAIL_CHUNK_BYTES, position);
        position -= length;
        const buffer = Buffer.allocUnsafe(length);
        readSync(fd, buffer, 0, length, position);
        for (let index = 0; index < length; index++) {
          if (buffer[index] === NEWLINE) newlines++;
        }
        chunks.push(buffer);
      }
      chunks.reverse();
      return { text: Buffer.concat(chunks).toString("utf8"), reachedStart: position === 0 };
    } finally {
      closeSync(fd);
    }
  }
}

const boards = new Map<string, CollabBoard>();
let rootOverride: string | null = null;

/** 测试钩子：把黑板根目录重定向到临时目录。传 null 恢复默认（并关闭句柄）。 */
export function setCollabBoardRootForTest(root: string | null): void {
  closeAllBoards();
  boards.clear();
  rootOverride = root === null ? null : root;
}

/** 测试钩子：清内存缓存但保留文件（用于验证「重放」路径）。 */
export function resetCollabBoardsForTest(): void {
  closeAllBoards();
  boards.clear();
}

function closeAllBoards(): void {
  for (const board of boards.values()) board.close();
}

/** `<agentDir>/collab/<sessionId>.jsonl` */
/**
 * U+FFFD（�）是「字节按 UTF-8 解码失败」留下的化石。
 *
 * 最常见的一种：汉字先被按 GBK(cp936) 编码成字节，再被当 UTF-8 解码 ——
 * 一个汉字两字节全非法，于是变成两个 U+FFFD，ASCII 却完好无损
 * （聊天记录里看到的就是「◆◆◆◆3d◆◆」这种半截可读的乱码）。这是**不可逆**的：
 * 原始字节已经丢了，任何"修复"都只能靠同一内容的干净副本。
 *
 * 所以闸门放在写入侧，黑板里永不出现 U+FFFD。读侧的老数据用
 * `node scripts/board-encoding.mjs scan|repair|drop` 处理。
 */
const REPLACEMENT_CHAR = "\uFFFD";

function assertDecodable(label: string, value: string): void {
  const bad = value.split(REPLACEMENT_CHAR).length - 1;
  if (bad === 0) return;
  throw new BoardError(
    `${label} contains ${bad} U+FFFD (undecodable byte): the payload was decoded with the wrong charset ` +
      "(UTF-8 text read as/after GBK, or a non-UTF-8 child-process stdout). " +
      "Re-send it as UTF-8 — U+FFFD cannot be repaired afterwards.",
  );
}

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
