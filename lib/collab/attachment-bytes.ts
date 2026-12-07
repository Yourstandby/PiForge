/**
 * 附件字节转换：纯函数，不碰 DOM / 网络，单独一个文件是为了能直接跑 node --test
 * （attachment.ts 依赖 @/ 别名与浏览器 API，测试环境加载不了）。
 */

/**
 * 裸 base64（可带 `data:` 前缀）→ 原始字节。
 *
 * processImageFile 的 data 字段是**没有前缀的 base64**，mimeType 单独返回；
 * 早先按 data URL 解析它，正则永远匹配失败 → 所有图片一律报「解码失败」。
 */
export function base64Bytes(data: string, mimeType: string): { bytes: Uint8Array; mimeType: string } | null {
  if (!data) return null;
  let payload = data;
  let type = mimeType || "application/octet-stream";
  if (data.startsWith("data:")) {
    const comma = data.indexOf(",");
    if (comma < 0) return null;
    type = data.slice(5, comma).split(";")[0] || type;
    payload = data.slice(comma + 1);
  } else {
    /* 传进来的若是 data URL 的残段（非纯 base64 前缀），把元信息部分切掉。 */
    const comma = data.indexOf(",");
    if (comma >= 0 && !/^[A-Za-z0-9+/=\s]+$/.test(data.slice(0, comma))) payload = data.slice(comma + 1);
  }
  try {
    const binary = atob(payload.replace(/\s+/g, ""));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return { bytes, mimeType: type };
  } catch {
    return null;
  }
}
