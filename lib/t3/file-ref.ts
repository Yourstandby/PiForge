import { parseFileReference, resolveFileReferencePath } from "../file-links.ts";

/**
 * 行内代码 → 文件引用（正文里的 `app/t3.css` 变成可点开的 chip）。
 *
 * 判定放在纯函数里有两个原因：
 *   1. 要能单测 —— 「哪些词算文件」是这个功能最容易出错的地方；
 *   2. 调用方**必须先问再渲染**。用 React 元素判真会让所有非文件的行内代码消失
 *      （元素永远为真），这是实现时真踩到的一个坑。
 */
export interface FileRef {
  readonly path: string;
  readonly name: string;
  readonly label: string;
  readonly line?: number;
}

/**
 * 看起来像文件：有路径分隔符，或者有「字母开头」的扩展名。
 * 扩展名必须含字母，否则 `v1.2.3`、`1.5` 这种版本号/数字也会变成文件入口。
 */
export function looksLikeFile(path: string): boolean {
  if (path.includes("/") || path.includes("\\")) return true;
  return /\.[a-z][a-z0-9]{0,5}$/iu.test(path);
}

function basename(filePath: string): string {
  const parts = filePath.replace(/\\/g, "/").split("/");
  return parts[parts.length - 1] || filePath;
}

export function resolveFileRef(text: string, cwd?: string | null): FileRef | null {
  const reference = parseFileReference(text);
  if (!reference || !looksLikeFile(reference.path)) return null;
  const resolved = resolveFileReferencePath(reference, cwd);
  if (!resolved) return null;
  return {
    path: resolved,
    name: basename(resolved),
    label: text.trim().replace(/^@/u, ""),
    ...(reference.line === undefined ? {} : { line: reference.line }),
  };
}
