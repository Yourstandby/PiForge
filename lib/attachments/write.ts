"use client";

/**
 * 主对话附件落盘：写进 `.pi/attachments/`，只把相对路径交回提示词。
 *
 * 为什么不是 base64：非图文件（PDF/Excel/压缩包）base64 进会话会把 JSONL
 * 撑爆，而且模型拿到一整块 base64 也没法用 —— 它需要的是一个能 read 的路径。
 * 图片不走这里：图片继续以 base64 进会话，历史里由 content block 直接重放。
 *
 * 为什么发送时才写：粘贴后没发送就不该在磁盘上留孤儿文件（协作侧同一个教训）。
 */
import { ATTACHMENT_DIR } from "./plan.ts";

export interface WrittenAttachment {
  /** 相对 cwd 的路径，直接进提示词。 */
  path: string;
  size: number;
}

export type WriteAttachmentResult =
  | ({ ok: true } & WrittenAttachment)
  | { ok: false; reason: string };

/** 文件名先去危险字符再截尾：保留扩展名，避免磁盘上出现一堆无后缀的怪东西。 */
export function safeAttachmentName(name: string): string {
  return (name || "file").replace(/[^\w.\-]+/g, "_").slice(-80) || "file";
}

export async function writeAttachmentFile(
  cwd: string,
  name: string,
  bytes: Uint8Array,
  mimeType: string,
): Promise<WriteAttachmentResult> {
  const safe = safeAttachmentName(name);
  const target = ATTACHMENT_DIR + "/" + Date.now().toString(36) + "-" + safe;
  const absolute = cwd.replace(/[\\/]+$/, "") + "/" + target;
  const form = new FormData();
  form.append("file", new Blob([bytes as unknown as BlobPart], { type: mimeType || "application/octet-stream" }), safe);
  try {
    const response = await fetch("/api/files/" + absolute.split("/").map(encodeURIComponent).join("/"), {
      method: "POST",
      body: form,
    });
    if (!response.ok) {
      /* 状态码必须带出去：403 是路径策略拒绝，404 是目录不存在，人只看这一句就能定位。 */
      const detail = await response.text().catch(() => "");
      return { ok: false, reason: "HTTP " + response.status + (detail ? " " + detail.trim().slice(0, 120) : "") };
    }
    const data = (await response.json().catch(() => ({}))) as { size?: number };
    return { ok: true, path: target, size: typeof data.size === "number" ? data.size : bytes.length };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}
