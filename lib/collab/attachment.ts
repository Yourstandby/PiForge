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
import { encodeImageForModel, imageExtensionForMime, processImageFile } from "@/lib/image-attachment";
import { ATTACHMENT_DIR } from "@/lib/attachments/plan";
/* 纯函数单独放一个文件：附件模块依赖 @/ 别名与浏览器 API，测试环境加载不了。 */
import { base64Bytes } from "./attachment-bytes";

/**
 * 附件目录与主对话共用同一个常量（`lib/attachments/plan.ts` 的 `.pi/attachments`）。
 *
 * 这里原来是各写一份的 `.pi/collab-attachments`。两份目录都不进工作树，差别看着
 * 只有一行 —— 但在按目录做策略的机器上（企业 DLP 加密、目录白名单、备份与审计
 * 范围）差别是致命的：主对话贴图正常，协作栏贴进来的图落盘即被加密，再读回来
 * 是密文，于是「图一直在盘上，但人和模型打开都是坏的」。同一件事只该有一个目录。
 *
 * 压图链路本来就是共用的（processImageFile / encodeImageForModel），所以除目录之外
 * 协作侧与主对话没有任何处理差异，改这一行即等价。
 */

/** 附件落地失败的原因：只用来给人看，不参与控制流。 */
export type AttachmentFailure = { name: string; reason: string };

/**
 * 待发送的附件：先在内存里压好（图片已经缩到视觉模型长边上限），
 * 发送那一刻才落盘 —— 粘贴后没发送就不该在磁盘上留东西。
 */
export interface PendingAttachment {
  kind: "image" | "file";
  /** 原始文件名，UI 上显示用。 */
  name: string;
  size: number;
  mimeType: string;
  /** 已压好的字节；图片是重编码结果，其它文件是原文。 */
  bytes: Uint8Array;
  /** 图片发给模型时的像素尺寸（processImageFile 缩放后的结果），非图片缺省。 */
  width?: number;
  height?: number;
}

/** 存到磁盘后返回的相对路径（相对 cwd），失败带原因一起回 —— 静默失败是查不出来的。 */
export async function writeAttachment(
  cwd: string,
  name: string,
  bytes: Uint8Array | string,
  mimeType: string,
): Promise<{ ok: true; path: string; size: number } | { ok: false; reason: string }> {
  const safe = (name || "file").replace(/[^\w.\-]+/g, "_").slice(-80);
  /* 图片按重编码后的 mime 修正扩展名：内联时它已不是原来的 png/jpeg。 */
  const stamped = renameForMime(safe, mimeType);
  const stamp = Date.now().toString(36);
  const target = ATTACHMENT_DIR + "/" + stamp + "-" + stamped;
  const form = new FormData();
  /* 字符串（data URL 解出来的图片）也要按文件写：POST /api/files 只认 multipart。 */
  const blob =
    typeof bytes === "string"
      ? new Blob([bytes], { type: mimeType })
      : new Blob([bytes as unknown as BlobPart], { type: mimeType });
  form.append("file", blob, stamped);
  const absolute = cwd.replace(/[\\/]+$/, "") + "/" + target;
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
    return { ok: true, path: target, size: typeof data.size === "number" ? data.size : blob.size };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}



/** 重编码后扩展名要跟着 mime 走，否则磁盘上是 .png 里装着 webp。 */
function renameForMime(name: string, mimeType: string): string {
  const ext = imageExtensionForMime(mimeType);
  if (!ext) return name;
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  return stem + "." + ext;
}

/**
 * 一批粘贴/拖入的文件 → 待发送附件（只在内存里压缩，不落盘）。
 *
 * 图片走 processImageFile（缩到 1568 长边并重编码），其它文件原样读入；
 * 任一文件失败就跳过，不影响其余 —— 贴图不是发送的前置条件。
 * 落盘推迟到 `commitAttachments`，取消/不发送时磁盘上什么都不留。
 */
export async function toPendingAttachments(
  files: readonly File[],
  onFailure?: (failure: AttachmentFailure) => void,
): Promise<PendingAttachment[]> {
  const out: PendingAttachment[] = [];
  const fail = (name: string, reason: string) => onFailure?.({ name, reason });
  for (const file of files) {
    const label = file.name || "image.png";
    try {
      if (isImageAttachment(label, file.type)) {
        const processed = await processImageFile(file);
        /*
         * processImageFile 给的 data 是裸 base64（rawAttachment 已经把前缀切掉了），
         * mimeType 单独带 —— 别再按 data URL 解析，那样必然匹配失败。
         */
        const decoded = base64Bytes(processed.data, processed.mimeType);
        if (!decoded) {
          fail(label, "图片解码失败（base64 数据为空或非法）");
          continue;
        }
        out.push({
          kind: "image",
          name: renameForMime(label, decoded.mimeType),
          size: decoded.bytes.length,
          mimeType: decoded.mimeType,
          bytes: decoded.bytes,
          /* 只有这几张是真正进 prompt 的字节，token 估算必须按它们的尺寸算。 */
          width: processed.width || undefined,
          height: processed.height || undefined,
        });
        continue;
      }
      out.push({
        kind: "file",
        name: file.name || "file",
        size: file.size,
        mimeType: file.type || "application/octet-stream",
        bytes: new Uint8Array(await file.arrayBuffer()),
      });
    } catch (error) {
      fail(label, error instanceof Error ? error.message : String(error));
    }
  }
  return out;
}

/**
 * 待发送附件 → 黑板附件：到这一步才真正写盘。
 *
 * 失败逐条回原因，成功的照常进黑板 —— 一张图写不进去不该拦住整条消息。
 */
export async function commitAttachments(
  cwd: string,
  pending: readonly PendingAttachment[],
  onFailure?: (failure: AttachmentFailure) => void,
): Promise<BoardAttachment[]> {
  const out: BoardAttachment[] = [];
  for (const item of pending) {
    const written = await writeAttachment(cwd, item.name, item.bytes, item.mimeType);
    if (!written.ok) {
      onFailure?.({ name: item.name, reason: written.reason });
      continue;
    }
    out.push({
      kind: item.kind,
      path: written.path,
      name: item.name,
      size: written.size,
      ...(item.kind === "image" && item.width && item.height ? { width: item.width, height: item.height } : {}),
    });
  }
  return out;
}

/**
 * 一批粘贴/拖入的文件 → 黑板附件（立即落盘）。
 *
 * 保留给「先落盘再交给黑板」的老路径；对话框现在走
 * toPendingAttachments + commitAttachments，避免粘贴即产生孤儿文件。
 */
export async function toBoardAttachments(
  cwd: string,
  files: readonly File[],
  /**
   * 失败回调：贴图失败必须有人看见原因。
   * 以前这里静默 continue，界面只闪一下「上传中」，人拿不到任何线索。
   */
  onFailure?: (failure: AttachmentFailure) => void,
): Promise<BoardAttachment[]> {
  const out: BoardAttachment[] = [];
  const fail = (name: string, reason: string) => onFailure?.({ name, reason });
  for (const file of files) {
    const label = file.name || "image.png";
    try {
      if (isImageFileLike(file.name, file.type)) {
        const processed = await processImageFile(file);
        /*
         * processImageFile 给的 data 是裸 base64（rawAttachment 已经把前缀切掉了），
         * mimeType 单独带 —— 别再按 data URL 解析，那样必然匹配失败。
         */
        const decoded = base64Bytes(processed.data, processed.mimeType);
        if (!decoded) {
          fail(label, "图片解码失败（base64 数据为空或非法）");
          continue;
        }
        const written = await writeAttachment(cwd, label, decoded.bytes, decoded.mimeType);
        if (!written.ok) {
          fail(label, written.reason);
          continue;
        }
        out.push({
          kind: "image",
          path: written.path,
          name: label,
          size: written.size,
          ...(processed.width && processed.height
            ? { width: processed.width, height: processed.height }
            : {}),
        });
        continue;
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      const written = await writeAttachment(
        cwd,
        file.name || "file",
        bytes,
        file.type || "application/octet-stream",
      );
      if (!written.ok) {
        fail(label, written.reason);
        continue;
      }
      out.push({ kind: "file", path: written.path, name: file.name || written.path, size: written.size });
    } catch (error) {
      // 单个附件读不出来不该挡住整条消息，但原因要留给人。
      fail(label, error instanceof Error ? error.message : String(error));
    }
  }
  return out;
}

/**
 * 剪贴板里没有文件、但有一张可解码的图片（复制网页上的图、右键「复制图片」、
 * 某些截图工具只往剪贴板塞 image/* blob 而不进 data.files）。
 *
 * Chromium 对这类内容 items 全是 kind=string，files 为空 —— 老实现只查 file 项，
 * 于是「按了 Ctrl+V 却什么都没发生」。
 */
function hasClipboardImage(data: DataTransfer): boolean {
  const items = Array.from(data.items ?? []);
  if (items.some((item) => item.kind === "file" && (item.type || "").startsWith("image/"))) return true;
  return Array.from(data.types ?? []).some((type) => (type || "").toLowerCase().startsWith("image/"));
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

/**
 * 剪贴板里是不是「一张图」：用来决定要不要拦截这次粘贴。
 *
 * 只有内容确实是图才拦 —— 拦纯文本会让文字再也贴不进输入框。
 */
export function clipboardHasImage(data: DataTransfer | null): boolean {
  return Boolean(data && hasClipboardImage(data));
}

/** 剪贴板图片被当成零字节空文件时（部分 Linux / 老截图工具）的兜底名。 */
const PASTED_IMAGE_NAME = "pasted-image";

function extensionForPastedMime(mimeType: string): string {
  const sub = (mimeType || "").split("/")[1] || "png";
  return sub === "jpeg" ? "jpg" : sub.replace(/\+xml$/, "");
}

/**
 * 把剪贴板里的图片取成 File。
 *
 * 顺序：异步 getType("image/png")（Electron 里最全）→ items 里的 image blob → data.files。
 * 三步都空就返回 null，调用方按普通文本处理 —— 宁可贴成文字，也不能吃了一次 Ctrl+V 什么都没有。
 */
export async function imageFromClipboard(data: DataTransfer | null): Promise<File | null> {
  if (!data) return null;
  const stamp = Date.now().toString(36);

  const fromBlob = (blob: Blob | null | undefined): File | null => {
    if (!blob || blob.size === 0) return null;
    const mimeType = blob.type || "image/png";
    const name = PASTED_IMAGE_NAME + "-" + stamp + "." + extensionForPastedMime(mimeType);
    if (typeof File !== "undefined") return new File([blob], name, { type: mimeType });
    /* 极端环境没有 File 构造器：至少把 type 带上，processImageFile 靠它分流。 */
    return Object.assign(blob, { name }) as unknown as File;
  };

  try {
    /* getType 在部分 TS lib 里没声明（浏览器/Electron 实际都有），按可选能力取。 */
    const getType = (data as unknown as { getType?: (type: string) => Promise<Blob | null> }).getType;
    const blob = getType ? await getType.call(data, "image/png") : null;
    const file = fromBlob(blob);
    if (file) return file;
  } catch {
    /* getType 不是所有平台都实现，落到下面的同步路径。 */
  }

  for (const item of Array.from(data.items ?? [])) {
    if (item.kind !== "file" || !(item.type || "").startsWith("image/")) continue;
    const file = fromBlob(item.getAsFile());
    if (file) return file;
  }

  return Array.from(data.files ?? []).find((file) => file.size > 0) ?? null;
}

/**
 * 图片判定（含扩展名兜底）。
 *
 * 剪贴板来的 blob 常常 type 为空、名字是生造名 —— 只看扩展名会把它当普通文件落盘，
 * Agent 那边拿到的路径读不出像素，图就白贴了。
 */
export function isImageAttachment(name: string, mimeType: string | undefined): boolean {
  return isImageFileLike(name, mimeType);
}

/** 有文件在拖：用来决定 drop 时 preventDefault（否则窗口会导航到该文件）。 */
export function hasFileDrag(data: DataTransfer | null): boolean {
  return Boolean(data && Array.from(data.types ?? []).includes("Files"));
}

const MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  bmp: "image/bmp",
  svg: "image/svg+xml",
  avif: "image/avif",
};

/** 一次派发最多附几张图：再多就是拿 token 换噪点，也让模型挑不出重点。 */
export const MAX_DISPATCH_IMAGES = 4;

/**
 * 黑板附件 → 可预览 URL。
 *
 * 两个都必须带上，缺一个就是破图：
 *
 * 1. **绝对路径**：`/api/files` 只认绝对路径，相对路径会被当成盘符根
 *    （见 route 里 `filePathFromSegments`）。
 * 2. **`?type=read`**：route 的 `type` 缺省值是 `"list"` —— 不带它就不会走
 *    "这是文件、按扩展名给 Content-Type"那条分支，而是去做目录列举，
 *    返回的响应浏览器当不了图片。缩略图因此一直显示破图，而文件本身是好的。
 *    仓库里读图的地方（FileViewer / FloatingFileViewer）全都带这个参数，
 *    只有这里漏了 —— 也就是"贴图落盘正确、面板永远显示破图"的根因。
 */
export function attachmentHref(cwd: string | null | undefined, path: string): string {
  const base = cwd ? cwd.replace(/[\\/]+$/, "") + "/" + path : path;
  const encoded = base.split(/[\\/]+/).map(encodeURIComponent).join("/");
  return "/api/files/" + encoded + "?type=read";
}

/**
 * 黑板里的图片附件 → prompt 的 `images` 字段（ImageContent）。
 *
 * 这是「贴图能不能被看见」的分界线：主对话发 prompt 时把图编进 images，
 * 协作对话以前只把路径写进正文，模型得自己 read；模型答「看不到」时，
 * 人以为图没贴上，其实图一直在盘上。现在两处同一条链路。
 *
 * 任何一张读失败都只是少一张图，不阻断派发 —— 正文里的路径仍然可 read。
 */
export async function boardImagesForModel(
  cwd: string | null | undefined,
  attachments: readonly BoardAttachment[] | undefined,
): Promise<{ type: "image"; data: string; mimeType: string }[]> {
  const out: { type: "image"; data: string; mimeType: string }[] = [];
  for (const item of attachments ?? []) {
    if (item.kind !== "image") continue;
    if (out.length >= MAX_DISPATCH_IMAGES) break;
    try {
      const response = await fetch(attachmentHref(cwd, item.path));
      if (!response.ok) continue;
      const blob = await response.blob();
      const name = item.name || "image.png";
      const file = new File([blob], name, { type: blob.type || mimeForName(name) });
      const encoded = await encodeImageForModel(file);
      out.push({ type: "image", data: encoded.data, mimeType: encoded.mimeType });
    } catch {
      continue;
    }
  }
  return out;
}

/**
 * 由文件名推 MIME。
 *
 * 黑板附件只存 name + path，没有 MIME：查看器要靠它决定下载文件的后缀
 * （jpg 存成 .png 打不开）。推不出来时按 png 处理，交给浏览器按内容嗅探。
 */
export function mimeForName(name: string): string {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  return MIME_BY_EXT[ext] ?? "image/png";
}
