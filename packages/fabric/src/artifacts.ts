/**
 * 内容寻址产物库（Fabric artifact）。
 *
 * 为什么不让 payload 走协议帧：协议是单连接 NDJSON 多路复用，一个大帧会把后面的
 * 心跳 pong 一起排队，对端就会误判离线、触发重连、任务重跑。所以帧里只出现
 * {sha256, len, kind} 这个引用，真正的字节落在这里，按引用单次拉取。
 *
 * 存储：<agentDir>/fabric/artifacts/<前两位>/<sha256>
 * 清理：容量/条数上限按 LRU 淘汰（mtime 即访问时间），TTL 由调用方带引用集合来扫。
 */
import { createHash } from "node:crypto";
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

export const ARTIFACT_MAX_BYTES = 512 * 1024 * 1024;
export const ARTIFACT_MAX_OBJECTS = 1_000;
/** 没被任何任务引用的对象：一天后就没用了。 */
export const ARTIFACT_UNREFERENCED_TTL_MS = 24 * 60 * 60 * 1000;
/** 被任务引用的对象：留一周，够事后追查。 */
export const ARTIFACT_REFERENCED_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** 单次读上限：引用里带 len，超过这个值的读取要显式允许。 */
export const ARTIFACT_MAX_OBJECT_BYTES = 256 * 1024 * 1024;

export type ArtifactKind = "input" | "result" | "diff" | "log" | "bundle";

export interface ArtifactRef {
  sha256: string;
  len: number;
  kind: ArtifactKind;
}

export class ArtifactError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "ArtifactError";
    this.code = code;
  }
}

const SHA256_RE = /^[0-9a-f]{64}$/;

export function artifactsRoot(agentDir: string): string {
  return join(agentDir, "fabric", "artifacts");
}

export function isArtifactRef(value: unknown): value is ArtifactRef {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const ref = value as Record<string, unknown>;
  return (
    typeof ref.sha256 === "string" &&
    SHA256_RE.test(ref.sha256) &&
    typeof ref.len === "number" &&
    Number.isInteger(ref.len) &&
    ref.len >= 0 &&
    typeof ref.kind === "string"
  );
}

export function sanitizeRef(value: unknown): ArtifactRef {
  if (!isArtifactRef(value)) throw new ArtifactError("E_INVALID_PARAMS", "invalid artifact ref");
  if (value.len > ARTIFACT_MAX_OBJECT_BYTES) {
    throw new ArtifactError("E_ARTIFACT_TOO_LARGE", "artifact exceeds the single-object limit");
  }
  return { sha256: value.sha256, len: value.len, kind: value.kind as ArtifactKind };
}

export interface ArtifactStoreOptions {
  root?: string;
  maxBytes?: number;
  maxObjects?: number;
}

export class ArtifactStore {
  private readonly root: string;
  private readonly maxBytes: number;
  private readonly maxObjects: number;
  /** LRU 逻辑时钟（毫秒），保证连续触碰拿到严格递增的 mtime。 */
  private clock = 0;

  constructor(agentDir: string, options: ArtifactStoreOptions = {}) {
    this.root = options.root ?? artifactsRoot(agentDir);
    this.maxBytes = options.maxBytes ?? ARTIFACT_MAX_BYTES;
    this.maxObjects = options.maxObjects ?? ARTIFACT_MAX_OBJECTS;
  }

  /** 幂等：同样的内容写两次只有一个对象（sha256 就是幂等键）。 */
  put(data: Buffer, kind: ArtifactKind = "input"): ArtifactRef {
    if (data.length > ARTIFACT_MAX_OBJECT_BYTES) {
      throw new ArtifactError("E_ARTIFACT_TOO_LARGE", "artifact exceeds the single-object limit");
    }
    const sha256 = createHash("sha256").update(data).digest("hex");
    const file = this.pathFor(sha256);
    if (!existsSync(file)) {
      mkdirSync(dirname(file), { recursive: true });
      const temp = file + ".tmp";
      writeFileSync(temp, data);
      renameSync(temp, file);
    }
    // 新对象同样算“刚用过”，统一盖单调时间戳：Windows 的系统时钟粒度约 15.6ms，
    // 同一拍里连续写入的三个对象 mtime 会完全相等，LRU 淘汰就会删到别人。
    this.touch(sha256);
    this.enforceQuota();
    return { sha256, len: data.length, kind };
  }

  /** 读取并校验：内容被改过或截断一律报 E_ARTIFACT_CORRUPT，不把坏数据交给任务。 */
  read(ref: ArtifactRef): Buffer {
    const safe = sanitizeRef(ref);
    const file = this.pathFor(safe.sha256);
    if (!existsSync(file)) throw new ArtifactError("E_ARTIFACT_MISSING", "artifact not found");
    const data = readFileSync(file);
    const digest = createHash("sha256").update(data).digest("hex");
    if (digest !== safe.sha256) {
      throw new ArtifactError("E_ARTIFACT_CORRUPT", "artifact content does not match its sha256");
    }
    if (safe.len !== data.length) {
      throw new ArtifactError("E_ARTIFACT_CORRUPT", "artifact length does not match its ref");
    }
    this.touch(safe.sha256);
    return data;
  }

  stream(ref: ArtifactRef) {
    const safe = sanitizeRef(ref);
    const file = this.pathFor(safe.sha256);
    if (!existsSync(file)) throw new ArtifactError("E_ARTIFACT_MISSING", "artifact not found");
    this.touch(safe.sha256);
    return createReadStream(file);
  }

  has(sha256: string): boolean {
    return SHA256_RE.test(sha256) && existsSync(this.pathFor(sha256));
  }

  stats(): { bytes: number; objects: number } {
    let bytes = 0;
    let objects = 0;
    for (const entry of this.entries()) {
      bytes += entry.size;
      objects += 1;
    }
    return { bytes, objects };
  }

  /** 按 LRU（mtime）淘汰到配额以内。写得进来但永远删不掉，最终会把磁盘吃满。 */
  enforceQuota(now = Date.now()): { removed: number; bytesFreed: number } {
    const entries = this.entries();
    let bytes = entries.reduce((sum, entry) => sum + entry.size, 0);
    let objects = entries.length;
    let removed = 0;
    let bytesFreed = 0;
    for (const entry of entries) {
      if (bytes <= this.maxBytes && objects <= this.maxObjects) break;
      rmSync(entry.file, { force: true });
      bytes -= entry.size;
      objects -= 1;
      bytesFreed += entry.size;
      removed += 1;
    }
    void now;
    return { removed, bytesFreed };
  }

  /** TTL 清理：被引用的留一周，没被引用的留一天。 */
  sweep(
    referenced: Iterable<string> = [],
    now = Date.now(),
  ): { removed: number; bytesFreed: number } {
    const keep = new Set(referenced);
    const referencedTtl = ARTIFACT_REFERENCED_TTL_MS;
    const unreferencedTtl = ARTIFACT_UNREFERENCED_TTL_MS;
    let removed = 0;
    let bytesFreed = 0;
    for (const entry of this.entries()) {
      const ttl = keep.has(entry.sha256) ? referencedTtl : unreferencedTtl;
      if (now - entry.mtime <= ttl) continue;
      rmSync(entry.file, { force: true });
      removed += 1;
      bytesFreed += entry.size;
    }
    return { removed, bytesFreed };
  }

  private pathFor(sha256: string): string {
    if (!SHA256_RE.test(sha256)) throw new ArtifactError("E_INVALID_PARAMS", "bad sha256");
    return join(this.root, sha256.slice(0, 2), sha256);
  }

  /**
   * 单调递增的毫秒时间戳：同一毫秒（Windows 上甚至是同一 15.6ms 时钟拍）里的连续
   * 操作也必须分得出先后，否则 mtime 打平后 LRU 淘汰顺序退化成 readdir 顺序。
   * 只能按整毫秒推进——stat().mtimeMs 是 double，毫秒以下在今天的时间戳量级上根本存不下。
   */
  private nextStamp(): number {
    const now = Date.now();
    this.clock = now > this.clock ? now : this.clock + 1;
    return this.clock;
  }

  private touch(sha256: string): void {
    const at = new Date(this.nextStamp());
    try {
      utimesSync(this.pathFor(sha256), at, at);
    } catch {
      // 触碰失败只影响 LRU 精度，不影响正确性。
    }
  }

  private entries(): { sha256: string; file: string; size: number; mtime: number }[] {
    if (!existsSync(this.root)) return [];
    const collected: { sha256: string; file: string; size: number; mtime: number }[] = [];
    for (const bucket of readdirSync(this.root)) {
      if (!/^[0-9a-f]{2}$/.test(bucket)) continue;
      const bucketDir = join(this.root, bucket);
      let names: string[];
      try {
        names = readdirSync(bucketDir);
      } catch {
        continue;
      }
      for (const name of names) {
        if (!SHA256_RE.test(name)) continue;
        const file = join(bucketDir, name);
        try {
          const stat = statSync(file);
          if (!stat.isFile()) continue;
          collected.push({ sha256: name, file, size: stat.size, mtime: stat.mtimeMs });
        } catch {
          // 并发删除，跳过。
        }
      }
    }
    return collected.sort((a, b) => a.mtime - b.mtime);
  }
}
