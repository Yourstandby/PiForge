/**
 * 侧栏偏好的磁盘读写：**只给服务端用**。
 *
 * 类型、默认值、校验、补丁合并都在 `lib/sidebar-preferences.ts`，那一份被
 * 客户端组件（SessionSidebar → useSidebarPreferences）直接 import，所以里面
 * 一个字都不能碰 `fs` / `path` —— 否则 Turbopack 构建浏览器目标时报
 * `Module not found: Can't resolve 'fs'`，整个 `npm run build` 挂掉。
 * 有过一次：`lib/sidebar-preferences.ts` 自己带 fs 落盘，dev 下能跑（Node runtime
 * 提供 fs），生产静态导出才炸。
 *
 * 因此 fs 相关的三个函数单独放这里，路由（app/api/sidebar-projects）与单测引用本文件。
 */
import { existsSync, mkdirSync, readFileSync } from "fs";
import { dirname, join } from "path";
import { writeFileAtomic } from "./atomic-write.ts";
import {
  sanitizeSidebarPreferences,
  SIDEBAR_PREFERENCES_FILENAME,
  type SidebarPreferences,
} from "./sidebar-preferences.ts";

export { SIDEBAR_PREFERENCES_FILENAME };

export function sidebarPreferencesPath(agentDir: string): string {
  return join(agentDir, SIDEBAR_PREFERENCES_FILENAME);
}

/** 磁盘上的偏好；文件不存在或损坏时返回 null（调用方据此决定是否做一次性迁移）。 */
export function readSidebarPreferences(agentDir: string): SidebarPreferences | null {
  const path = sidebarPreferencesPath(agentDir);
  if (!existsSync(path)) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return sanitizeSidebarPreferences(parsed);
  } catch {
    return null;
  }
}

export function writeSidebarPreferences(agentDir: string, preferences: SidebarPreferences): SidebarPreferences {
  const sanitized = sanitizeSidebarPreferences(preferences);
  const path = sidebarPreferencesPath(agentDir);
  mkdirSync(dirname(path), { recursive: true });
  writeFileAtomic(path, `${JSON.stringify(sanitized, null, 2)}\n`);
  return sanitized;
}
