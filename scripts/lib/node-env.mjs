/**
 * node 子进程堆上限的**唯一真相**。改这里，别在各脚本里手抄。
 *
 * 踩过的坑：pi 宿主给每个子进程设 `NODE_OPTIONS=--max-old-space-size=192`，于是在
 * pi 会话里跑重活（tsc --noEmit / next build / node --test 全量 / electron-builder）
 * 一律 `FATAL ERROR: Reached heap limit`，退出码 134；而 CI 不设这个变量，于是
 * 长期"本地红、线上绿"，每次排查都先踩一遍假阳性。
 *
 * 之前只在 `verify.mjs` 里剥 flag，其余入口各抄一份（next-build / verify-build-isolation /
 * build-agent-host），新脚本忘了抄就又漏一个 —— 这才是没根治的原因。
 *
 * 三层防线，覆盖面递增：
 *   1. 仓库根 `.npmrc` 的 `node-options=`：npm 对所有 lifecycle script **替换**
 *      NODE_OPTIONS（npm 11 实测），所以 `npm run *` / `npm test` 天生拿到大堆。
 *   2. {@link nodeChildEnv}：自己 spawn 的 node 子进程一律走它。
 *   3. {@link ensureHeapFloor}：入口自愈——发现自己在小堆里，就带大堆重开一次，
 *      覆盖 `node scripts/xxx.mjs`（绕过 npm）这条路径。
 *
 * 回归守卫：`scripts/check-node-env.mjs`（`npm run check:node-env`），三层任一失效即红。
 */
import { spawnSync } from "node:child_process";
import process from "node:process";
import v8 from "node:v8";

/** 这台仓库的默认堆上限（MB）。tsc 全量 + next build 都在 6 GB 内舒服跑完。 */
export const DEFAULT_HEAP_MB = 6144;

/**
 * `next dev` 的默认堆上限（MB）——**故意比 {@link DEFAULT_HEAP_MB} 小**。
 *
 * 构建任务（tsc 全量、next build、node --test）需要 6 GB 才不撞墙；开发服务器不是构建任务。
 * 以前 `scripts/dev.mjs` 走同一条 {@link nodeChildEnv}，Next 拿到 6 GB 堆顶，V8 就没有理由
 * 提前 GC：模块图 + HMR 历史只增不减，实测 3 小时涨到 3.4 GB RSS（`start-server.js`），
 * 整机内存压力上来后表现为「切会话卡」。
 *
 * 压到 3 GB 之后 V8 会真正回收旧空间；真撞上限会明确抛 heap limit（比无声涨到 4 GB+ 好排查），
 * 撞了就 `PIFORGE_DEV_HEAP_MB=4096 npm run dev`。
 */
export const DEFAULT_DEV_SERVER_HEAP_MB = 3072;

/** 低于这个数就不算"够用"（< 4 GB 的 tsc 全量基本没戏）。 */
export const MIN_SAFE_HEAP_MB = 4096;

const HEAP_FLAG = /^--(max-old-space-size|max-semi-space-size|max-heap-size)=/;

/** 剥掉内存类 flag，其余（--enable-source-maps 等）原样保留。 */
export function stripHeapFlags(nodeOptions = "") {
  return String(nodeOptions)
    .split(/\s+/)
    .filter(Boolean)
    .filter((flag) => !HEAP_FLAG.test(flag))
    .join(" ");
}

/** 只清内存类 flag；别的 NODE_OPTIONS 内容不动。返回新对象，不改入参。 */
export function sanitizeNodeOptions(env = {}) {
  const next = { ...env };
  if (!next.NODE_OPTIONS) return next;
  const kept = stripHeapFlags(next.NODE_OPTIONS);
  if (kept) next.NODE_OPTIONS = kept;
  else delete next.NODE_OPTIONS;
  return next;
}

/** `PIFORGE_HEAP_MB` 覆盖默认值（度量 / 故意压小堆的脚本用）。 */
export function heapMbFromEnv(env = {}, fallback = DEFAULT_HEAP_MB) {
  const raw = Number(env.PIFORGE_HEAP_MB);
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

/**
 * 开发服务器的堆上限：默认 {@link DEFAULT_DEV_SERVER_HEAP_MB}，`PIFORGE_DEV_HEAP_MB` 覆盖。
 *
 * 与 {@link heapMbFromEnv} 分开是刻意的：`PIFORGE_HEAP_MB` 是「这台机器给 node 多少」的
 * 全局旋钮（verify / build 都吃它），开发服务器要有自己的、更小的顶。谁都别回退到 6 GB。
 */
export function devServerHeapMb(env = {}, fallback = DEFAULT_DEV_SERVER_HEAP_MB) {
  const raw = Number(env.PIFORGE_DEV_HEAP_MB);
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

/**
 * 交给 node 子进程的环境：剥掉宿主注入的小堆，再显式给大堆。
 * 用法：`spawn(process.execPath, args, { env: nodeChildEnv(process.env) })`。
 */
export function nodeChildEnv(env = {}, { heapMb = heapMbFromEnv(env) } = {}) {
  const next = sanitizeNodeOptions(env);
  const flag = `--max-old-space-size=${heapMb}`;
  next.NODE_OPTIONS = next.NODE_OPTIONS ? `${next.NODE_OPTIONS} ${flag}` : flag;
  return next;
}

/** 当前进程实际的堆上限（MB）。小堆时 v8 报的会比 flag 大一截，别拿 flag 反推。 */
export function heapLimitMb() {
  return Math.round(v8.getHeapStatistics().heap_size_limit / (1024 * 1024));
}

/** 自愈重启的防重入标记，避免小堆 → 重启 → 还是小堆的死循环。 */
export const HEAP_FLOOR_MARKER = "PIFORGE_HEAP_FLOOR";

/**
 * 入口自愈：当前进程堆不够就带大堆把自己重开一次（一次性，最多一层）。
 *
 * 调用方约定（两行）：
 *   const floor = ensureHeapFloor();
 *   if (floor.restarted) process.exit(floor.status ?? 1);
 *
 * 只有 **NODE_OPTIONS 里的** 小堆会被推翻；调用方显式按命令行/环境给的值
 * （`node --max-old-space-size=256 x.mjs`、`PIFORGE_HEAP_MB=256`）一律尊重，
 * 否则 soak / 度量脚本会静默失效。
 */
export function ensureHeapFloor({
  env = process.env,
  floorMb = heapMbFromEnv(env),
  argv = process.argv,
  execPath = process.execPath,
  execArgv = process.execArgv,
  spawn = spawnSync,
  stdio = "inherit",
} = {}) {
  const limitMb = heapLimitMb();
  if (env[HEAP_FLOOR_MARKER] === "1") return { restarted: false, limitMb, floorMb, reason: "already-restarted" };
  const explicit = Number(env.PIFORGE_HEAP_MB);
  const askedSmall = Number.isFinite(explicit) && explicit > 0 && explicit < floorMb;
  if (askedSmall) return { restarted: false, limitMb, floorMb, reason: "explicit-heap" };
  const explicitArgv = execArgv.some((arg) => HEAP_FLAG.test(arg));
  if (explicitArgv) return { restarted: false, limitMb, floorMb, reason: "explicit-heap" };
  if (limitMb >= floorMb * 0.95) return { restarted: false, limitMb, floorMb, reason: "heap-ok" };

  const child = spawn(execPath, [`--max-old-space-size=${floorMb}`, ...argv.slice(1)], {
    stdio,
    env: { ...nodeChildEnv(env, { heapMb: floorMb }), [HEAP_FLOOR_MARKER]: "1" },
  });
  return { restarted: true, limitMb, floorMb, status: child.status ?? 1, reason: "restarted" };
}
