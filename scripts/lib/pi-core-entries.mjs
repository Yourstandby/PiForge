/**
 * Pi SDK 的「可热替换核心」入口表。
 *
 * 每一条 = host 里真实出现的裸 import specifier → pi-core 目录下的固定文件名。
 * host 侧 build 把这些 specifier external 成 `./pi-core/<name>.mjs`，pi-core 侧 build
 * 用同一次 esbuild build（splitting）产出这些入口，保证 SDK 内部模块只有一份实例。
 *
 * 新增一条的前提：`agent-host/` / `lib/` / `app/` 里真的 import 了它。
 */
export const PI_CORE_ENTRIES = {
  core: "@earendil-works/pi-coding-agent",
  ai: "@earendil-works/pi-ai",
  "ai-compat": "@earendil-works/pi-ai/compat",
  mcp: "@earendil-works/pi-mcp",
  "mcp-oauth": "@earendil-works/pi-mcp/oauth",
  "agent-core": "@earendil-works/pi-agent-core",
};

/** host 代码里出现的 specifier → 相对 pi-core 的 filename（host.mjs 里用的就是这个）。 */
export const PI_CORE_SPECIFIERS = Object.fromEntries(
  Object.entries(PI_CORE_ENTRIES).map(([name, specifier]) => [specifier, `./pi-core/${name}.mjs`]),
);

/**
 * host ↔ core 的调用面版本。
 *
 * host 侧只要改了「怎么用 SDK」（新增 API 调用、改初始化顺序等），就必须 +1：
 * 升级核心时用它拦住「新核心 + 旧 host」这种混搭（用户选了 3b：强制配套）。
 */
export const PI_CORE_HOST_API = 1;

/** esbuild 的 resolve 器：裸 SDK specifier → `./pi-core/<name>.mjs`（external）。 */
export function piCoreResolvePlugin() {
  return {
    name: "pi-core-external",
    setup(build) {
      // 注意：esbuild 的 filter 走 Go 正则，不能用 JS 的 (?u) / u 标志。
      build.onResolve({ filter: /^@earendil-works\/(pi-coding-agent|pi-ai|pi-mcp|pi-agent-core)(\/.*)?$/ }, (args) => {
        const specifier = PI_CORE_SPECIFIERS[args.path];
        return specifier ? { path: specifier, external: true } : undefined;
      });
    },
  };
}
