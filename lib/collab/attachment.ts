"use client";

/**
 * 协作对话框的附件落地：把人粘贴/拖进来的图片与文件写进会话目录，只把路径交给黑板。
 *
 * 为什么落盘而不是内联 base64：正文有 4000 字上限，base64 既截断又双倍烧 token；
 * 而模型要看图只看路径就够（它自己有 read 工具）。图片先按视觉模型长边上限收缩，
 * 体积与图片 token 都能降一个量级（复用 lib/image-attachment 的处理链）。
 */
import type { BoardAttachment } from "@contract/domains/board";
import { isImageFileLike } from "@/lib/composer-files";
import { processImageFile } from "@/lib/image-attachment";

/** 附件目录：跟着项目走，但整目录 gitignore 掉，不污染工作树。 */
const ATTACHMENT_DIR = ".pi/collab-attachments";

/** 存到磁盘后返回的相对路径（相对 cwd），失败返回 null —— 附件不是发送的前提。 */
async function writeAttachment(
  cwd: string,
  name: string,
  bytes: Uint8Array | string,
  mimeType: string,
): Promise<{ path: string; size: number } | null> {
  const safe = (name || "file").replace(/[^\w.\-]+/g, "_").slice(-80);
  const stamp = Date.now().toString(36);
  const target = ATTACHMENT_DIR + "/" + stamp + "-" + safe;
  const form = new FormData();
  /* 字符串（data URL 解出来的图片）也要按文件写：POST /api/files 只认 multipart。 */
  const blob =
    typeof bytes === "string"
      ? new Blob([bytes], { type: mimeType })
      : new Blob([bytes as unknown as BlobPart], { type: mimeType });
  form.append("file", blob, safe);
  const absolute = cwd.replace(/[\\/]+$/, "") + "/" + target;
  try {
    const response = await fetch("/api/files/" + absolute.split("/").map(encodeURIComponent).join("/"), {
      method: "POST",
      body: form,
    });
    if (!response.ok) return null;
    const data = (await response.json().catch(() => ({}))) as { size?: number };
    return { path: target, size: typeof data.size === "number" ? data.size : blob.size };
  } catch {
    return null;
  }
}

/** data URL → 原始字节（processImageFile 返回的是 data URL）。 */
function dataUrlBytes(dataUrl: string): { bytes: Uint8Array; mimeType: string } | null {
  const match = /^data:([^;,]+)?(;base64)?,([\s\S]*)$/.exec(dataUrl);
  if (!match) return null;
  const mimeType = match[1] ?? "application/octet-stream";
  const payload = match[3] ?? "";
  if (match[2]) {
    const binary = atob(payload);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return { bytes, mimeType };
  }
  return { bytes: new TextEncoder().encode(decodeURIComponent(payload)), mimeType };
}

/**
 * 一批粘贴/拖入的文件 → 黑板附件。
 *
 * 图片走 processImageFile（缩到 1568 长边），其它文件原样落地；任一文件失败就跳过，
 * 不影响其余 —— 贴图不是发送的前置条件。
 */
export async function toBoardAttachments(cwd: string, files: readonly File[]): Promise<BoardAttachment[]> {
  const out: BoardAttachment[] = [];
  for (const file of files) {
    try {
      if (isImageFileLike(file.name, file.type)) {
        const processed = await processImageFile(file);
        const decoded = dataUrlBytes(processed.data);
        if (!decoded) continue;
        const written = await writeAttachment(cwd, file.name || "image.png", decoded.bytes, decoded.mimeType);
        if (!written) continue;
        out.push({ kind: "image", path: written.path, name: file.name || "image.png", size: written.size });
        continue;
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      const written = await writeAttachment(cwd, file.name || "file", bytes, file.type || "application/octet-stream");
      if (!written) continue;
      out.push({ kind: "file", path: written.path, name: file.name || written.path, size: written.size });
    } catch {
      // 单个附件读不出来不该挡住整条消息。
    }
  }
  return out;
}

/**
 * 从剪贴板/拖拽数据里取文件。
 *
 * 截图常常只出现在 items[kind=file] 里（而不是 files），两条都查一遍。
 */
export function filesFromDataTransfer(data: DataTransfer | null): File[] {
  if (!data) return [];
  const direct = Array.from(data.files ?? []);
  if (direct.length > 0) return direct;
  return Array.from(data.items ?? [])
    .filter((item) => item.kind === "file")
    .map((item) => item.getAsFile())
    .filter((file): file is File => Boolean(file));
}

/** 有文件在拖：用来决定 drop 时 preventDefault（否则窗口会导航到该文件）。 */
export function hasFileDrag(data: DataTransfer | null): boolean {
  return Boolean(data && Array.from(data.types ?? []).includes("Files"));
}
