import { SettingsManager, getAgentDir } from "@earendil-works/pi-coding-agent";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { createPiRuntime } from "../../../lib/pi-runtime.ts";
import { readDesktopSettings } from "../../../lib/desktop-settings.ts";
import { pickAutoTargets } from "../../../lib/model-routing.ts";
import { sceneModel } from "../../../lib/scene-profiles.ts";

export const dynamic = "force-dynamic";

/**
 * 结果缓存：createPiRuntime() 实测首次 545ms、预热后约 130ms，而模型列表
 * 会在开新标签 / 刷新窗口时被重复请求。短 TTL 把重复请求压到 ~0ms；
 * 改模型配置后前端会 bump modelsRefreshKey 并重取，最多多等 5s 的旧值。
 */
const MODELS_CACHE_TTL_MS = 5_000;
let cachedModels: { at: number; body: ModelsPayload } | null = null;

interface ModelsPayload {
  models: Record<string, string>;
  modelList: { id: string; name: string; provider: string; input?: string[] }[];
  defaultModel: { provider: string; modelId: string } | null;
  thinkingLevels: Record<string, string[]>;
  thinkingLevelMaps: Record<string, Record<string, string | null>>;
  autoRouting: { fast: { provider: string; modelId: string } | null; strong: { provider: string; modelId: string } | null };
  activeScene: string;
}

export async function GET() {
  if (cachedModels && Date.now() - cachedModels.at < MODELS_CACHE_TTL_MS) {
    return Response.json(cachedModels.body);
  }
  const nameMap = new Map<string, string>();
  let modelList: { id: string; name: string; provider: string; input?: string[] }[] = [];
  let defaultModel: { provider: string; modelId: string } | null = null;
  const thinkingLevels: Record<string, string[]> = {};
  const thinkingLevelMaps: Record<string, Record<string, string | null>> = {};
  let autoRouting: ReturnType<typeof pickAutoTargets> = { fast: null, strong: null };

  try {
    const agentDir = getAgentDir();
    const { registry } = await createPiRuntime();
    const available = registry.getAvailable();
    modelList = available.map((m: { id: string; name: string; provider: string; input?: string[] }) => ({
      id: m.id,
      name: m.name,
      provider: m.provider,
      input: m.input,
    }));
    for (const m of available) {
      const key = `${m.provider}:${m.id}`;
      nameMap.set(key, m.name);
      thinkingLevels[key] = getSupportedThinkingLevels(m);
      if (m.thinkingLevelMap) thinkingLevelMaps[key] = m.thinkingLevelMap;
    }

    const settings = SettingsManager.create(process.cwd(), agentDir);
    const provider = settings.getDefaultProvider();
    const modelId = settings.getDefaultModel();
    if (provider) {
      defaultModel = { provider, modelId: modelId ?? available[0]?.id ?? "" };
    }
    autoRouting = pickAutoTargets(
      available.map((m: { id: string; name: string; provider: string }) => ({
        id: m.id,
        name: m.name,
        provider: m.provider,
      })),
      defaultModel ?? undefined,
    );

    // User-picked Auto targets win, but only when they are still available.
    const desktopSettings = readDesktopSettings(agentDir);
    const availableKeys = new Set(
      available.map((m: { id: string; provider: string }) => `${m.provider}:${m.id}`),
    );
    const fast = desktopSettings.autoRoutingFast;
    const strong = desktopSettings.autoRoutingStrong;
    // 场景档案里的主模型优先于 pi 的默认模型（私密场景必须真正切到本地模型），
    // 但模型已经不在可用列表里时不要假装生效。
    const activeScene = desktopSettings.activeScene ?? "normal";
    const sceneTarget = sceneModel(desktopSettings.sceneProfiles?.[activeScene]);
    if (sceneTarget && availableKeys.has(`${sceneTarget.provider}:${sceneTarget.modelId}`)) {
      defaultModel = sceneTarget;
    }
    if (fast && availableKeys.has(`${fast.provider}:${fast.modelId}`)) {
      autoRouting.fast = { provider: fast.provider, modelId: fast.modelId };
    }
    if (strong && availableKeys.has(`${strong.provider}:${strong.modelId}`)) {
      autoRouting.strong = { provider: strong.provider, modelId: strong.modelId };
    }
  } catch { /* return empty */ }

  const body: ModelsPayload = {
    models: Object.fromEntries(nameMap),
    modelList,
    defaultModel,
    thinkingLevels,
    thinkingLevelMaps,
    autoRouting,
    // 私密场景下前端据此把活跃会话也切过去，而不是只有新会话才换模型。
    activeScene: readDesktopSettings(getAgentDir()).activeScene ?? "normal",
  };
  // 读不到模型时不缓存：那多半是配置暂时坏了，不能把空列表钉住 5s。
  if (modelList.length > 0) cachedModels = { at: Date.now(), body };
  return Response.json(body);
}
