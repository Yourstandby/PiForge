import { T3PreviewClient } from "./T3PreviewClient";
import { loadLatestTranscript } from "./live-data";

/**
 * 服务端只做一件事：把最近一次真实会话的 messages 取出来（纯 JSON）。
 * 转换和渲染都在 <T3PreviewClient> 里，因为 buildTranscriptTurns 属于 "use client" 模块。
 * 读盘失败不该把验活页一起搞挂 —— 拿不到就渲染示例数据那一段。
 */
export default async function T3PreviewPage() {
  const live = await loadLatestTranscript().catch((error) => {
    console.error("[t3-preview] live transcript failed:", error);
    return null;
  });
  return <T3PreviewClient live={live} />;
}
