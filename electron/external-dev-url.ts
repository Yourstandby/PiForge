/**
 * PIFORGE_DEV_URL 的解析（纯函数，便于单测）。
 *
 * 用途：未打包的 Electron 只当"浏览器"，连一个**已经在跑**的 next dev。
 *
 * 为什么需要它：next dev 用 .next/dev/lock 做单实例互斥。PIFORGE_USE_NEXT=1
 * 那条老路径会让 Electron 自己再 spawn 一个 next dev —— 第二个进程抢锁立刻退出，
 * Electron 又按退避策略反复重启，窗口永远停在"正在启动本地服务"。
 * 共用同一个 dev server 既避开锁，又保住渲染层的 HMR。
 */

/** 环境变量名（未打包才生效，见 electron/main.ts 的 externalDevServer）。 */
export const EXTERNAL_DEV_URL_ENV = "PIFORGE_DEV_URL";

export type ExternalDevServer = {
  /** 规范化 origin（无尾斜杠），用于导航白名单与窗口加载拼接。 */
  origin: string;
  url: URL;
};

/**
 * 解析外部 dev server 地址。
 *
 * 只接受 http/https：这个开关的语义是"连一个本地跑的 next dev"，
 * 传 file: / piforge: 之类会让导航白名单形同虚设。
 * 路径/查询串一律忽略 —— 窗口路径由 PiForge 自己按 ?cwd= 拼。
 */
export function parseExternalDevUrl(raw: string | null | undefined): ExternalDevServer | null {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (!url.hostname) return null;
  return { origin: url.origin, url };
}
