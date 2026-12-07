/**
 * 信任判定缓存（服务端）。
 *
 * `trust.evaluate` 是一次 Host RPC，而 Host 是**按需启动**的：第一条消息之前它
 * 往往还没起，于是这条纯计算的小问题要陪着等整个进程启动 —— 实测 5.6 秒
 * （202 派发响应里 5.65s 有 5s 落在这一句上）。
 *
 * 判定结果只跟 (cwd, 信任库文件, 会话内临时信任) 有关，短时间内不会变；
 * 按 cwd 缓存几秒，冷 Host 的启动成本就只付一次，后续派发是毫秒级。
 *
 * 注意：Host 侧的会话内临时信任（sessionOnlyTrust）可能让冷缓存判负；
 * 因此缓存里只放**判定结果**、TTL 取短（默认 15s），并在写入信任决策的
 * 那条路由里主动失效，别让"刚点了信任还弹框"重现。
 */

export interface TrustVerdict {
  action: string;
  trusted?: boolean;
  /** 409 时要回给界面的信任握手内容（原样透传）。 */
  payload?: Record<string, unknown>;
}

interface CacheRow {
  at: number;
  verdict: TrustVerdict;
}

const DEFAULT_TTL_MS = 15_000;
const cache = new Map<string, CacheRow>();
const inflight = new Map<string, Promise<TrustVerdict>>();

function ttlMs(): number {
  /* 空字符串不能当 0：Number("") === 0 会让缓存默认处于"关闭"状态。 */
  const raw = process.env.PIFORGE_TRUST_CACHE_MS?.trim();
  if (!raw) return DEFAULT_TTL_MS;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_TTL_MS;
}

/** 同一 cwd 的并发请求共享一次 RPC：首屏同时来三条也不该打三次 Host。 */
export async function evaluateTrustCached(
  call: (cwd: string) => Promise<TrustVerdict>,
  cwd: string,
): Promise<TrustVerdict> {
  const ttl = ttlMs();
  const hit = cache.get(cwd);
  if (hit && ttl > 0 && Date.now() - hit.at < ttl) return hit.verdict;

  const running = inflight.get(cwd);
  if (running) return running;

  const task = call(cwd)
    .then((verdict) => {
      cache.set(cwd, { at: Date.now(), verdict });
      return verdict;
    })
    .finally(() => {
      inflight.delete(cwd);
    });
  inflight.set(cwd, task);
  return task;
}

/** 信任决策变了（用户点了「信任 / 不信任」）就把它清掉，别拿旧判定挡人。 */
export function forgetTrustVerdict(cwd?: string): void {
  if (cwd) cache.delete(cwd);
  else cache.clear();
}
