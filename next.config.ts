import type { NextConfig } from "next";
import { readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";

const projectRoot = dirname(fileURLToPath(import.meta.url));

const { version } = JSON.parse(readFileSync(join(projectRoot, "package.json"), "utf8")) as { version: string };
let piVersion = "unknown";
try {
  const piPkgPath = join(projectRoot, "node_modules/@earendil-works/pi-coding-agent/package.json");
  piVersion = (JSON.parse(readFileSync(piPkgPath, "utf8")) as { version: string }).version;
} catch { /* package not found, use default */ }

/**
 * P1-4：默认构建「静态导出」（`out/`，由 Electron `piforge://` 协议直出，无 HTTP 监听）；
 * `PIFORGE_NEXT_STANDALONE=1` 构建旧路径（`PIFORGE_USE_NEXT=1` 回退 + 打包取 node_modules 用）。
 */
const WANTS_STATIC_EXPORT = process.env.PIFORGE_NEXT_STANDALONE !== "1";

/**
 * 并行构建隔离：设了 `PIFORGE_BUILD_TAG` 就给产物目录加后缀（`out-a/`、`.next-static-a/`），
 * 多个会话 / worktree worker 可以同时 `npm run build:static` 而不互相清目录。
 * 未设时行为与之前完全一致（打包链路零影响）；开发服务器永远用未加后缀的 `.next`。
 *
 * 规则必须与 `scripts/lib/build-dirs.mjs` 一致，`build-dirs.test.mjs` 会断言这段没漂移。
 */
const BUILD_TAG = (process.env.PIFORGE_BUILD_TAG ?? "").trim().replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32);
const BUILD_SUFFIX = BUILD_TAG ? `-${BUILD_TAG}` : "";

/**
 * 生产构建才切换 `output` / `distDir` / `pageExtensions`。
 *
 * 开发服务器（`next dev`）必须保留默认 `pageExtensions`：否则 `app/api/**\/route.ts`
 * 不被当成路由文件，`npm run dev` 的 `/api/*` 全部 404（P1-4 落地时踩到的坑，
 * 已在 `next.config.test` 之外的 dev 冒烟里复核）。
 *
 * 静态导出时去掉 `ts`：`app/api/**\/route.ts` 由 Agent Host 的
 * `agent-host/api-router.ts` 分派，Next 不该再把它当 route handler 编译 ——
 * 否则 `export const dynamic = "force-dynamic"` 会让静态导出直接报错。
 */
export default function config(phase: string): NextConfig {
  const isDevServer = phase === "phase-development-server";
  const staticExport = !isDevServer && WANTS_STATIC_EXPORT;

  return {
    output: staticExport ? "export" : "standalone",
    // 两套构建产物互不覆盖：静态导出用 `.next-static`（产物在 `out/`），
    // 回退用的 standalone 留在 `.next`（`npm run dev` 也用它）。
    distDir: staticExport ? `.next-static${BUILD_SUFFIX}` : isDevServer ? ".next" : `.next${BUILD_SUFFIX}`,
    ...(staticExport ? { pageExtensions: ["tsx"] } : {}),
    // The dev-only floating "N" ball never ships in a build; hide it in dev too.
    devIndicators: false,
    /**
     * Turbopack 的 workspace root 必须钉死，别让它自己探测。
     *
     * 不写这条时，standalone 构建（`output: "standalone"`）会把 root 判到项目的
     * **父目录**（这里是 `D:\Pi`），于是 CSS 里 `@import "tailwindcss"` 这种 bare
     * import 从父目录开始解析，报 `Can't resolve 'tailwindcss' in 'D:\Pi'`，整个
     * build 直接挂。静态导出那条路径不触发（所以 `npm run build` 一直绿、只有
     * `build:standalone` 红），排查时极易误判成依赖没装。
     * 钉在 projectRoot 后两条路径行为一致；`build-dirs.test.mjs` 有断言防回退。
     */
    turbopack: { root: projectRoot },
    /**
     * dev 的 Turbopack 持久化文件系统缓存（Next 16 默认开）一旦和源码树失配，
     * HMR 会硬崩：`Cell CellId { ... EcmascriptMergedChunkVersion } no longer exists
     * in task ... <EcmascriptBuildNodeChunkListContent as VersionedContent>::update`，
     * 同时吐 `FATAL: An unexpected Turbopack error occurred` 与 %TEMP%\next-panic-*.log。
     * 多会话共用同一个 checkout（git checkout / 批量改写绕过 watcher 的写入顺序）最容易
     * 把它喂坏，而且 `.next/dev` 会一路涨到 GB 级（本机实测 1.2G）。
     * 所以 dev 侧默认关掉；要试持久缓存用 `PIFORGE_DEV_FS_CACHE=1`。
     * 只影响「dev 重启后首次编译」，运行期 HMR 与 prod 构建缓存都不受影响。
     */
    experimental: {
      turbopackFileSystemCacheForDev: process.env.PIFORGE_DEV_FS_CACHE === "1",
    },
    /**
     * 同一个 root 也要交给 webpack / tracing：standalone 构建里 Next 会用
     * `outputFileTracingRoot` 推断"项目根"，不钉时它同样会往上探到父目录，
     * 于是 Tailwind 的 `@import "tailwindcss"` 从父目录解析失败
     * （`Can't resolve 'tailwindcss' in 'D:\Pi'`）。两条路径各钉一次才闭环，
     * 覆盖 Turbopack 与 `next build --webpack` 两种构建。
     */
    outputFileTracingRoot: projectRoot,
    serverExternalPackages: ["@earendil-works/pi-coding-agent", "@earendil-works/pi-ai", "@earendil-works/pi-mcp"],
    allowedDevOrigins: ["127.0.0.1", "localhost", "192.168.*.*"],
    outputFileTracingIncludes: {
      "/*": ["./node_modules/@earendil-works/pi-ai/**/*"],
    },
    outputFileTracingExcludes: {
      '*': [
        'release/**/*',
        'release-sizecheck/**/*',
        '.git/**/*',
        'dist/**/*',
        // 本地临时目录（gitignore）：里面有 CDP/profile 的 LOCK 文件时，
        // Turbopack 的 tracing 会直接失败，整个 next build 挂掉。
        'tmp/**/*',
        '**/*.test.ts',
        '**/*.test.tsx',
        '**/*.test.mjs',
        '**/*.test.js',
        'middleware.test.ts',
        'package.test.ts',
      ],
    },
    env: {
      NEXT_PUBLIC_APP_VERSION: version,
      NEXT_PUBLIC_PI_VERSION: piVersion,
    },
  };
}
