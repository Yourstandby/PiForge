/**
 * 附件进提示词的那一段文字。
 *
 * 单独抽出来的原因：主对话和协作黑板必须说同一句话。协作那边这句原来是
 * 硬编码在 buildDispatchMessage 里的，两边各写一份就会一边说"已随消息给出"、
 * 另一边说"必须先 read"，模型于是照着其中一个说法答"我看不到"。
 */
import { fileExtension } from "./plan.ts";

export interface InlineFileContent {
  name: string;
  /** 已经读进来的文本（可能被截断）。 */
  text: string;
  /** 是不是只给了开头一段。 */
  truncated?: boolean;
}

/** 内联文本的原样字数上限，超了就截断并明说 —— 静默截断会让模型以为文件就这么短。 */
export const INLINE_TEXT_MAX_CHARS = 12000;

export function clampInlineText(text: string): { text: string; truncated: boolean } {
  if (text.length <= INLINE_TEXT_MAX_CHARS) return { text, truncated: false };
  return { text: text.slice(0, INLINE_TEXT_MAX_CHARS), truncated: true };
}

function inlineBlock(file: InlineFileContent): string {
  const lang = fileExtension(file.name);
  const fence = "```";
  const tail = file.truncated
    ? "\n（以上只是文件开头 " + INLINE_TEXT_MAX_CHARS + " 个字符；要全文就用 read 工具读原件）"
    : "";
  return (
    "以下是拖入的文件 " + file.name + " 的内容" + (file.truncated ? "（已截断）" : "（完整）") + "：\n" +
    fence + lang + "\n" + file.text + "\n" + fence + tail
  );
}

/**
 * 组装附件段。没有任何附件时返回空串（调用方可以直接拼，不必判空）。
 *
 * 落盘附件为什么还要多一句 DLP 警告：某些机器上的 DLP 驱动会让直接读文件
 * 拿到密文（写盘正常、HTTP 读回也正常，只有 fs 读被打断）。模型看到乱码时
 * 若没有这条出口，就会断言"文件损坏/无法阅读"，而其实走本应用的接口是明文。
 */
export function assembleAttachmentPrompt(input: {
  inlineFiles?: readonly InlineFileContent[];
  diskPaths?: readonly string[];
}): string {
  const parts: string[] = [];
  const inlineFiles = input.inlineFiles ?? [];
  const diskPaths = (input.diskPaths ?? []).filter((path) => Boolean(path && path.trim()));
  for (const file of inlineFiles) parts.push(inlineBlock(file));
  if (diskPaths.length > 0) {
    parts.push(
      "附件 " + diskPaths.length + " 个（只是路径，需要时用 read 工具读，不要凭文件名猜内容）：\n" +
        diskPaths.map((path) => "- " + path).join("\n") +
        "\n若 read 拿到的是乱码，说明本机 DLP 加密了磁盘文件：改用 GET /api/files/<绝对路径> 取明文，" +
        "不要据此断言文件损坏或无法阅读。",
    );
  }
  return parts.join("\n\n");
}
