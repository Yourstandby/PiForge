/**
 * esbuild 产物里的 CJS 全局量（`require` / `__dirname` / `__filename`）注入。
 *
 * 历史：这两样以前都靠 esbuild 的 `banner`，也就是把
 *
 *   const require = createRequire(import.meta.url);
 *   const __dirname = fileURLToPath(new URL(".", import.meta.url));
 *
 * **硬写进每个输出文件的顶层作用域**。而 Pi SDK 从 1.8.0 起自己也这么写：
 * `dist/config.js` 顶层声明 `const __filename` / `const __dirname`。两边撞进同一个
 * 模块作用域后，Node 在**解析期**就报
 *
 *   SyntaxError: Identifier '__dirname' has already been declared
 *
 * 后果不是"某个功能坏了"，而是 host 进程 spawn 完立刻 code=1 退出 →
 * `piforge://app/api/**` 全部 `connect failed` → 503「Agent Host unavailable」，
 * 静态页却照旧渲染（窗口能开、引擎全死）。0.14.0 打包版就是这么挂的：
 * `resources/standalone/agent-host/pi-core/chunk-*.mjs:233`。
 *
 * 所以拆成两半，各用各的正确机制：
 *
 *   - `__dirname` / `__filename` → **esbuild `inject`**：只替换*自由引用*，
 *     依赖自己声明过的地方一个字节都不动，声明冲突从根上不存在；
 *   - `require` → 仍然是 **banner**，但只此一行。
 *
 * 为什么 `require` 不能用 inject：esbuild 生成的 `__require` 帮手会读**自由变量**
 * `require`（`typeof require !== "undefined" ? require : …`），那是 esbuild 自己
 * 吐出来的代码，`inject` 不碰它 —— 于是 helper 拿不到注入的 import，运行期抛
 * `Dynamic require of "child_process" is not supported`（cross-spawn → 整个 host 起不来）。
 * 而 `require` 这一行 banner 不会撞车：依赖里顶层声明 `require` 时，esbuild 为了
 * 自己的 CJS interop 会把它改名（实测 photon.js 的 `const require` → `require2`）。
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

/** 垫片文件名。放在构建用的临时目录里，构建完就删，不进产物。 */
export const CJS_GLOBALS_SHIM_NAME = "__piforge-cjs-globals.mjs";

/**
 * 唯一保留的 banner 行：给 esbuild 的 `__require` 帮手一个 `require` 绑定。
 * **不要往里加 `__dirname`** —— 那正是 SDK 1.8.0 撞车的位置。
 */
export const CJS_REQUIRE_BANNER =
  'import { createRequire as __piforgeCreateRequire } from "node:module"; const require = __piforgeCreateRequire(import.meta.url);';

/**
 * `__dirname` 必须指向**产物自身所在目录**：photon 靠它找并排的
 * `photon_rs_bg.wasm`，SDK 靠它找 `codemode-worker.js`。垫片会被打进产物里的
 * 某个 chunk，所以 `new URL(".", import.meta.url)` 与原来的 banner 完全等价。
 */
const SHIM_SOURCE = [
  'import { fileURLToPath as __piforgeFileURLToPath } from "node:url";',
  "export const __filename = __piforgeFileURLToPath(import.meta.url);",
  'export const __dirname = __piforgeFileURLToPath(new URL(".", import.meta.url));',
  "",
].join("\n");

/**
 * 把垫片写进 `dir` 并返回绝对路径（直接喂给 esbuild 的 `inject`）。
 * `dir` 必须是构建用的临时目录：垫片只参与打包，不落进最终产物。
 */
export function writeCjsGlobalsShim(dir) {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, CJS_GLOBALS_SHIM_NAME);
  writeFileSync(file, SHIM_SOURCE, "utf8");
  return file;
}
