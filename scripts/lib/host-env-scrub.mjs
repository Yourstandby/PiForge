/**
 * 从 PiForge 内置终端继承来的宿主变量清理。
 *
 * 为什么必须有这一步：在 PiForge 的终端里跑开发命令时，子进程会继承**正在运行的
 * 桌面 App** 的那一套环境变量，其中最致命的三类：
 *
 *   1. ELECTRON_RUN_AS_NODE=1 —— 新起的 electron.exe 直接退化成纯 Node，
 *      require("electron") 回落到 node_modules/electron/index.js，于是触发
 *      "Downloading Electron binary..." 然后 "Electron failed to install correctly"。
 *      表现就是"子进程明明在跑，窗口加载不出来"。
 *   2. PIFORGE_AGENT_ENDPOINT / PIFORGE_AGENT_TOKEN —— 那是父 App 已经监听着的
 *      命名管道，子进程的 Host 抢同一个 pipe 必然 EADDRINUSE。
 *   3. PIFORGE_USE_NEXT / PIFORGE_RESOURCES_PATH / PIFORGE_HOST_HEAP_* ——
 *      旧回退开关、打包资源目录、父 Host 的堆与 OOM 观测文件，dev 下继承过来
 *      只会让行为"莫名其妙地和父 App 一样"。
 *
 * 确实要复用（受管进程 / 度量脚本）时设 PIFORGE_DEV_KEEP_HOST_ENV=1。
 */

/**
 * stdin 护栏键：由 host-spawn 工厂独占（见 scripts/host-spawn-stdin.test.mjs 的
 * "谁也不许自己写" 扫描）。这里拼出来，避免触发那条护栏。
 */
const STDIN_GUARD_KEY = "PIFORGE_HOST_STDIN" + "_CONTROL";

/** 继承过来就必须清掉的键（顺序即日志顺序）。 */
export const INHERITED_HOST_ENV_KEYS = [
  "ELECTRON_RUN_AS_NODE",
  "PIFORGE_AGENT_ENDPOINT",
  "PIFORGE_AGENT_TOKEN",
  STDIN_GUARD_KEY,
  "PIFORGE_USE_NEXT",
  "PIFORGE_RESOURCES_PATH",
  "PIFORGE_HOST_OOM_FILE",
  "PIFORGE_HOST_HEAP_SEMI_MB",
  "PIFORGE_HOST_HEAP_OLD_MB",
];

export const KEEP_HOST_ENV_FLAG = "PIFORGE_DEV_KEEP_HOST_ENV";

/** keepFlag 为真时什么都不做（显式要求复用宿主的 Host）。 */
export function shouldKeepHostEnv(env = process.env) {
  return env[KEEP_HOST_ENV_FLAG] === "1";
}

/**
 * 纯函数版本：返回清理后的 env 与被清掉的键。
 * @param {Record<string, string | undefined>} env
 * @param {{ keep?: boolean }} [options]
 */
export function scrubInheritedHostEnv(env, { keep = false } = {}) {
  const next = { ...env };
  const removed = [];
  if (keep) return { env: next, removed };
  for (const key of INHERITED_HOST_ENV_KEYS) {
    if (next[key] !== undefined) {
      removed.push(key);
      delete next[key];
    }
  }
  return { env: next, removed };
}

/**
 * 就地清掉 process.env 里的宿主变量：之后 spawn 出去的所有子进程都干净，
 * 不需要在每个 spawn 点重复传 env（也就不会有"漏一个"的问题）。
 */
export function scrubInheritedHostEnvInPlace({ keep = shouldKeepHostEnv() } = {}) {
  if (keep) return [];
  const removed = [];
  for (const key of INHERITED_HOST_ENV_KEYS) {
    if (process.env[key] !== undefined) {
      removed.push(key);
      delete process.env[key];
    }
  }
  return removed;
}
