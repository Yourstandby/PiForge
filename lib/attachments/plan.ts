/**
 * 主对话附件：一个拖入/粘贴进来的文件该走哪条介质。
 *
 * 三条路，按代价从低到高：
 *
 * 1. reference —— 能确定它在工作区里，就只插一个 `@相对路径`，一个字都不落盘；
 * 2. inline-text —— 小文本文件直接把内容内联进提示词；既绕开磁盘（DLP 机器上
 *    直接读文件会拿到密文），又省掉模型一次 read 工具往返；
 * 3. disk —— 其余（PDF/Excel/压缩包/超大文本）必须先落盘，模型才有东西可 read。
 *
 * 以前"非图文件"一律塞 `@路径`，浏览器下还靠 /api/file-index 按文件名猜。
 * 猜错时模型会理直气壮地读另一个同名文件 —— 这里把那条兜底彻底删掉：
 * 拿不到确定的工作区路径，就走内联或落盘，绝不猜。
 */
/*
 * 这个模块刻意不 import 任何东西（连 @/lib/file-paths 都不引）：
 * 它是 `node --test` 直接跑的纯函数，路径别名和 .ts 后缀在测试环境里解析不了，
 * 为了两个十行的小工具函数引入一层解析依赖不值得。下面两个函数与
 * lib/file-paths.ts 的同名实现保持同一套规则。
 */

/** 与协作黑板对齐的数量上限：再多就不是附件，是搬家。 */
export const MAX_FILE_ATTACHMENTS = 8;

/** 单个附件上限。超过它连落盘都别试：写 100MB 进去只会把界面卡住。 */
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

/** 小文本改成内联而不是落盘的分界（12KB ≈ 3k token，够看一份配置/日志尾巴）。 */
export const TEXT_INLINE_MAX_BYTES = 12 * 1024;

/** 附件目录：跟项目走，被 `/.pi/*` 整体 gitignore 覆盖，不污染工作树。 */
export const ATTACHMENT_DIR = ".pi/attachments";

/** 一眼能当文本读的扩展名。二进制格式（docx/xlsx/pdf）全部排除。 */
export const TEXT_FILE_EXTENSIONS: readonly string[] = [
  "txt",
  "md",
  "markdown",
  "json",
  "jsonl",
  "yaml",
  "yml",
  "toml",
  "ini",
  "conf",
  "env",
  "csv",
  "tsv",
  "log",
  "xml",
  "html",
  "css",
  "scss",
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "py",
  "rb",
  "go",
  "rs",
  "java",
  "kt",
  "c",
  "h",
  "cpp",
  "hpp",
  "cs",
  "php",
  "sh",
  "bash",
  "ps1",
  "sql",
  "patch",
  "diff",
];

export type AttachmentUnusableReason = "too-large" | "no-workspace" | "read-failed";

export type AttachmentPlan =
  | { medium: "reference"; path: string }
  | { medium: "inline-text" }
  | { medium: "disk" }
  | { medium: "unusable"; reason: AttachmentUnusableReason };

export function fileExtension(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return "";
  return name.slice(dot + 1).toLowerCase();
}

/**
 * 能不能当文本内联。
 *
 * MIME 优先（`text/*` 一定算），扩展名兜底：不少来源（拖拽、剪贴板）给的
 * `file.type` 是空串，只信 MIME 会把 .log / .csv 全判成二进制。
 */
export function isTextFileLike(name: string, mimeType?: string): boolean {
  const mime = (mimeType ?? "").toLowerCase();
  if (mime.startsWith("text/")) return true;
  if (mime === "application/json" || mime === "application/xml" || mime === "application/x-yaml") return true;
  return TEXT_FILE_EXTENSIONS.includes(fileExtension(name));
}

/** Windows 盘符路径统一成正斜杠；POSIX 路径原样返回。 */
export function normalizePath(filePath: string): string {
  if (/^[a-zA-Z]:[\\/]/.test(filePath) || filePath.startsWith("\\\\")) {
    return filePath.replace(/\\/g, "/");
  }
  return filePath;
}

/** 工作区内 → 相对 cwd 的路径；否则原样返回绝对路径。 */
export function relativeToWorkspace(absolutePath: string, cwd?: string | null): string {
  if (!cwd) return absolutePath;
  const file = normalizePath(absolutePath);
  const root = normalizePath(cwd).replace(/\/+$/, "");
  const prefix = root + "/";
  /* Windows 大小写不敏感：只有大小写不同时也算命中，但切片长度按 root 取。 */
  if (file.toLowerCase().startsWith(prefix.toLowerCase())) return file.slice(prefix.length);
  return absolutePath;
}

/** 绝对路径是否落在工作区里（大小写与斜杠归一后再比，Windows 上两者都会咬人）。 */
export function isInsideWorkspace(absolutePath: string, cwd: string): boolean {
  const file = normalizePath(absolutePath).toLowerCase();
  const root = normalizePath(cwd).replace(/\/+$/, "").toLowerCase();
  return Boolean(root) && (file === root || file.startsWith(root + "/"));
}

/**
 * 判定一个文件的介质。
 *
 * 顺序即优先级：能引用就引用（零成本）→ 小文本内联（绕开磁盘且省一次 read）
 * → 没工作区就退回绝对路径引用 → 其余落盘。
 */
export function resolveFilePlan(input: {
  name: string;
  size: number;
  mimeType?: string;
  /** Electron 暴露的绝对路径；浏览器里恒为 null。 */
  absolutePath?: string | null;
  /** 当前项目根目录；未关联项目时为 null。 */
  cwd?: string | null;
}): AttachmentPlan {
  const { name, size, mimeType, absolutePath, cwd } = input;
  if (absolutePath && cwd && isInsideWorkspace(absolutePath, cwd)) {
    return { medium: "reference", path: relativeToWorkspace(absolutePath, cwd) };
  }
  if (size >= 0 && isTextFileLike(name, mimeType) && size <= TEXT_INLINE_MAX_BYTES) {
    return { medium: "inline-text" };
  }
  if (size > MAX_ATTACHMENT_BYTES) return { medium: "unusable", reason: "too-large" };
  if (!cwd) {
    /* 没工作区就没有落盘地：绝对路径至少还能让模型自己试一次 read。 */
    if (absolutePath) return { medium: "reference", path: absolutePath };
    return { medium: "unusable", reason: "no-workspace" };
  }
  return { medium: "disk" };
}
