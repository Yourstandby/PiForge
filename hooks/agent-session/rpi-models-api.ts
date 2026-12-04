/**
 * 浏览器侧的 rpi 模型目录。/api/models 是 pi 的目录，rpi 会话里用它选出来的 id
 * rpi 一个都不认（unknown model），所以这里单独取一份。
 */
export interface RpiModelOption {
  provider: string;
  id: string;
  name: string;
  contextWindow: number | null;
  maxTokens: number | null;
  thinking: boolean;
  images: boolean;
}

/** 与 /api/models 同一个道理：全局数据，模块级缓存 + 在途去重。 */
let cache: RpiModelOption[] | null = null;
let inflight: Promise<RpiModelOption[] | null> | null = null;

export function invalidateRpiModelCatalog(): void {
  cache = null;
}

export function fetchRpiModelCatalog(deps: { fetchImpl?: typeof fetch } = {}): Promise<RpiModelOption[] | null> {
  if (cache) return Promise.resolve(cache);
  if (!inflight) {
    const fetchImpl = deps.fetchImpl ?? fetch;
    inflight = fetchImpl("/api/rpi/models")
      .then((response) => (response.ok ? response.json() : null))
      .then((payload: { models?: RpiModelOption[] } | null) => {
        const models = Array.isArray(payload?.models) ? payload!.models : null;
        // 空目录不缓存：那多半是 rpi 二进制暂时不可用，缓存住会让选择器永久空。
        if (models && models.length > 0) cache = models;
        return models;
      })
      .catch(() => null)
      .finally(() => {
        inflight = null;
      });
  }
  return inflight;
}
