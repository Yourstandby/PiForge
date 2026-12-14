import { NextResponse } from "../../../lib/next-server-shim.ts";
import { SettingsManager, getAgentDir } from "@earendil-works/pi-coding-agent";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { errorMessage, getRequestId, jsonError, logApiError } from "../../../lib/api-error.ts";

export const dynamic = "force-dynamic";

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh"] as const;
const MODES = ["all", "one-at-a-time"] as const;
const CACHE_WARMING_MODES = ["off", "warm"] as const;

/** pi 1.6.1 把单一 showCacheMissNotices 拆成四条独立通知（Notices 分组）。 */
const NOTICE_KEYS = ["cacheMisses", "cacheWarming", "compactionCosts", "reasoningDrops"] as const;
type NoticeKey = (typeof NOTICE_KEYS)[number];
type NoticeSettingsSnapshot = Record<NoticeKey, boolean>;

interface SettingsSnapshot {
  defaultThinkingLevel: string;
  steeringMode: string;
  followUpMode: string;
  hideThinkingBlock: boolean;
  notices: NoticeSettingsSnapshot;
  compactionEnabled: boolean;
  retryEnabled: boolean;
  cacheWarming: string;
  showImages: boolean;
  enableSkillCommands: boolean;
}

function snapshot(manager: SettingsManager): SettingsSnapshot {
  const settings = manager.getSettings() as Record<string, unknown> & {
    compaction?: { enabled?: boolean };
    retry?: { enabled?: boolean };
    images?: { show?: boolean };
  };
  return {
    defaultThinkingLevel: String(settings.defaultThinkingLevel ?? "medium"),
    steeringMode: String(settings.steeringMode ?? "one-at-a-time"),
    followUpMode: String(settings.followUpMode ?? "one-at-a-time"),
    hideThinkingBlock: settings.hideThinkingBlock === true,
    notices: manager.getNotices(),
    compactionEnabled: settings.compaction?.enabled !== false,
    retryEnabled: settings.retry?.enabled !== false,
    // 真实生效的模式（未显式设置时是 pi 的默认值），不要再把 undefined 显示成 off。
    cacheWarming: manager.getCacheWarmingMode(),
    showImages: settings.images?.show !== false,
    enableSkillCommands: settings.enableSkillCommands === true,
  };
}

/** 整窗「恢复默认设置」请求：只带 reset，不带任何字段。 */
function isResetRequest(body: unknown): boolean {
  return typeof body === "object" && body !== null && (body as { reset?: unknown }).reset === true;
}

/**
 * 把 pi 的出厂设置写回本机。
 *
 * 不在这抄一份默认值：临时建一个空 agent 目录的 SettingsManager，它读不到
 * settings.json，`snapshot()` 出来的就是出厂值 —— 和界面显示同一个来源。
 */
async function applyPiDefaults(manager: SettingsManager): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "piforge-pi-defaults-"));
  try {
    const defaults = snapshot(SettingsManager.create(process.cwd(), dir));
    manager.setDefaultThinkingLevel(defaults.defaultThinkingLevel as never);
    manager.setSteeringMode(defaults.steeringMode as never);
    manager.setFollowUpMode(defaults.followUpMode as never);
    manager.setHideThinkingBlock(defaults.hideThinkingBlock);
    for (const key of NOTICE_KEYS) manager.setNotice(key, defaults.notices[key]);
    manager.setCompactionEnabled(defaults.compactionEnabled);
    manager.setRetryEnabled(defaults.retryEnabled);
    manager.setCacheWarmingMode(defaults.cacheWarming as never);
    manager.setShowImages(defaults.showImages);
    manager.setEnableSkillCommands(defaults.enableSkillCommands);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function GET(req: Request) {
  const requestId = getRequestId(req);
  try {
    const manager = SettingsManager.create(process.cwd(), getAgentDir());
    return NextResponse.json(snapshot(manager), { headers: { "x-request-id": requestId } });
  } catch (error) {
    logApiError({ route: "/api/settings", method: "GET", requestId, error });
    return jsonError(req, 500, errorMessage(error));
  }
}

export async function PUT(req: Request) {
  const requestId = getRequestId(req);
  try {
    const body = (await req.json()) as Partial<SettingsSnapshot> & {
      /** 老客户端仍在发的单开关：按上游迁移规则展开成四条通知。 */
      showCacheMissNotices?: boolean;
    };
    const manager = SettingsManager.create(process.cwd(), getAgentDir());
    if (isResetRequest(body)) await applyPiDefaults(manager);

    if (body.defaultThinkingLevel !== undefined) {
      if (!THINKING_LEVELS.includes(body.defaultThinkingLevel as (typeof THINKING_LEVELS)[number])) {
        return jsonError(req, 400, "invalid defaultThinkingLevel");
      }
      manager.setDefaultThinkingLevel(body.defaultThinkingLevel as never);
    }
    if (body.steeringMode !== undefined) {
      if (!MODES.includes(body.steeringMode as (typeof MODES)[number])) {
        return jsonError(req, 400, "invalid steeringMode");
      }
      manager.setSteeringMode(body.steeringMode as never);
    }
    if (body.followUpMode !== undefined) {
      if (!MODES.includes(body.followUpMode as (typeof MODES)[number])) {
        return jsonError(req, 400, "invalid followUpMode");
      }
      manager.setFollowUpMode(body.followUpMode as never);
    }
    if (body.hideThinkingBlock !== undefined) {
      manager.setHideThinkingBlock(body.hideThinkingBlock === true);
    }
    if (body.notices !== undefined) {
      for (const key of NOTICE_KEYS) {
        const value = body.notices[key];
        if (value !== undefined) manager.setNotice(key, value === true);
      }
    }
    if (body.showCacheMissNotices !== undefined) {
      for (const key of NOTICE_KEYS) manager.setNotice(key, body.showCacheMissNotices === true);
    }
    if (body.compactionEnabled !== undefined) {
      manager.setCompactionEnabled(body.compactionEnabled === true);
    }
    if (body.retryEnabled !== undefined) {
      manager.setRetryEnabled(body.retryEnabled === true);
    }
    if (body.cacheWarming !== undefined) {
      if (!CACHE_WARMING_MODES.includes(body.cacheWarming as (typeof CACHE_WARMING_MODES)[number])) {
        return jsonError(req, 400, "invalid cacheWarming");
      }
      manager.setCacheWarmingMode(body.cacheWarming as never);
    }
    if (body.showImages !== undefined) {
      manager.setShowImages(body.showImages === true);
    }
    if (body.enableSkillCommands !== undefined) {
      manager.setEnableSkillCommands(body.enableSkillCommands === true);
    }

    await manager.flush();
    return NextResponse.json(snapshot(manager), { headers: { "x-request-id": requestId } });
  } catch (error) {
    logApiError({ route: "/api/settings", method: "PUT", requestId, error });
    return jsonError(req, 500, errorMessage(error));
  }
}
