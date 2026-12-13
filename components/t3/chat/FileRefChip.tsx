"use client";

import { ExternalLinkIcon } from "lucide-react";

import { resolveHrefFileReference } from "@/lib/file-links";
import { resolveFileRef } from "@/lib/t3/file-ref";
import { T3FileIcon } from "./T3FileIcon";

/**
 * 文件引用 chip：`app/t3.css` 这种行内代码渲染成「图标 + 文件名 + 可点开」。
 *
 * 为什么值得单独做：正文里出现路径是最高频的事，纯文本等于让人自己复制粘贴到侧栏。
 * T3 的做法是行内代码在 workspace 里能解析成文件就变 chip；这里用同一套判定
 * （`lib/file-links.ts`），图标沿用 PiForge 的扩展名图标表，点击走 `onOpenFile`
 * —— 和文件树、链接点开是同一条路径，不会出现「chip 点开和侧栏点开不是同一个视图」。
 */

/**
 * T3 `ContextChip` 的类名，原样搬（含 `kind="mention"` 的强调色变量）。
 *
 * 之前那版是我自己写的「灰底圆角药丸」——T3 根本没有底色：它就是**彩色图标 + 彩色文字**，
 * 尺寸跟着字号走（`[&_svg]:size-[1em]`）。文字色取 `--context-chip-mention`，
 * 图标保留语言色，和 T3 的 `MarkdownFileLink`（`chipKind ?? "mention"`）一致。
 */
const CHIP_CLASS =
  "inline-flex max-w-full items-center gap-[0.2em] font-medium leading-[normal] [--context-chip-ink:var(--context-chip-message-ink,var(--context-chip-accent))] [--context-chip-accent:var(--context-chip-mention)] text-(--context-chip-ink) [&_svg]:size-[1em] [&_svg]:shrink-0 [&_svg]:self-center rounded-sm cursor-pointer focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-current";

export function FileRefChip({
  text,
  cwd,
  onOpenFile,
}: {
  text: string;
  cwd?: string | null;
  onOpenFile?: (filePath: string, fileName: string, line?: number) => void;
}) {
  const ref = resolveFileRef(text, cwd);
  if (!ref) return null;
  const { path: resolved, name, label, line } = ref;

  if (!onOpenFile) {
    // 没有打开能力时退回普通 span：看起来一样，但别做成点不动的按钮。
    return (
      <span className={CHIP_CLASS.replace(" cursor-pointer", "")}>
        <T3FileIcon name={name} />
        <span className="truncate">{label}</span>
      </span>
    );
  }

  return (
    <button
      type="button"
      onClick={() => onOpenFile(resolved, name, line)}
      title={`${resolved}${line ? `:${line}` : ""}`}
      className={CHIP_CLASS}
    >
      <T3FileIcon name={name} />
      <span className="truncate">{label}</span>
    </button>
  );
}

/** Markdown 链接里的文件路径（`[a](./src/x.ts)`）也走 chip；其余外链走系统浏览器。 */
export function FileRefLink({
  href,
  children,
  cwd,
  onOpenFile,
}: {
  href?: string;
  children: React.ReactNode;
  cwd?: string | null;
  onOpenFile?: (filePath: string, fileName: string, line?: number) => void;
}) {
  const target = resolveHrefFileReference(href, cwd);
  if (!target) {
    return (
      <a
        href={href}
        target="_blank"
        rel="noreferrer"
        className="inline-flex items-baseline gap-0.5 text-info-foreground underline underline-offset-2"
      >
        {children}
        <ExternalLinkIcon className="size-3 shrink-0 self-center" />
      </a>
    );
  }
  const name = target.path.replace(/\\/g, "/").split("/").pop() ?? target.path;
  if (!onOpenFile) return <span className={CHIP_CLASS.replace(" cursor-pointer", "")}>{children}</span>;
  return (
    <button
      type="button"
      onClick={() => onOpenFile(target.path, name, target.line)}
      title={target.path}
      className={CHIP_CLASS}
    >
      <T3FileIcon name={name} />
      <span className="truncate">{children}</span>
    </button>
  );
}
