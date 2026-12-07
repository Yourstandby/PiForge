/**
 * 工具输出的内容仓：sha256 寻址、原子写入、单一读取入口。
 *
 * 为什么单独一个模块：运行期外置（`context-externalize`）与压缩归档（`compaction-archive`）
 * 写的是**同一批目录、同一套 sha 规则**。写成两份的后果不是"重复"这么轻 —— 是
 * "运行期能读回的文件压缩后读不回来"这类只在特定时序才炸的不一致。
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface StoredText {
  sha: string;
  path: string;
  chars: number;
}

/** 只认"纯文本"内容：混了图片等分区的结果不能落盘（会丢二进制）。 */
export function textOfContent(content: unknown): string | null {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  const parts = content as Array<{ type?: string; text?: string }>;
  if (parts.some((part) => part.type !== "text")) return null;
  return parts.map((part) => part.text ?? "").join("");
}

export function shaOf(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

/**
 * 落盘一份正文，返回寻址信息。同内容只写一次。
 *
 * **原子写**：先写同目录下的 `.tmp` 再 `rename`。直接写目标路径的话，进程在这一步崩掉
 * 会留下截断文件，而 sha 已经写进占位符了 —— 之后 `read` 回来的是半截内容，还看不出来。
 */
export function storeText(storeDir: string, text: string): StoredText {
  const sha = shaOf(text);
  mkdirSync(storeDir, { recursive: true });
  const file = join(storeDir, `${sha}.txt`);
  if (!existsSync(file)) {
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, text, "utf8");
    try {
      renameSync(tmp, file);
    } catch {
      // rename 在 Windows 上遇到并发同名（另一个 agent 同时写同一份内容）会失败，
      // 但那种情况下目标文件已经由对方写成，内容相同 —— 不是错误。
      if (!existsSync(file)) throw new Error(`content store: cannot commit ${file}`);
    }
  }
  return { sha, path: file, chars: text.length };
}

/**
 * 同上，但带跨轮缓存：`known` 里已有的 sha 不再打一次 `existsSync`。
 *
 * 为什么值得单独一个函数：外置每轮都对历史里每一条大结果打一次 syscall，
 * 长会话下这是纯浪费（Windows 上 `existsSync` 比哈希还慢）。
 */
export function storeTextCached(storeDir: string, text: string, known: Set<string>): StoredText {
  const sha = shaOf(text);
  const file = join(storeDir, `${sha}.txt`);
  if (!known.has(sha)) {
    storeText(storeDir, text);
    known.add(sha);
    return { sha, path: file, chars: text.length };
  }
  return { sha, path: file, chars: text.length };
}

export function readStoredText(storeDir: string, sha: string): string | null {
  const file = join(storeDir, `${sha}.txt`);
  return existsSync(file) ? readFileSync(file, "utf8") : null;
}
