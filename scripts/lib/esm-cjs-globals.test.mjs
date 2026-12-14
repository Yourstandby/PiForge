/**
 * CJS 全局量注入的守卫。
 *
 * 为什么必须有：这套东西以前是 esbuild `banner`（顶层硬写 `const __dirname`），
 * 与 Pi SDK 1.8.0 `dist/config.js` 的顶层 `const __dirname` 撞车后，**打包版
 * Host 进程在解析期就死**（`SyntaxError: Identifier '__dirname' has already been
 * declared`），表现成 `/api/**` 全部 503「Agent Host unavailable」而静态页照旧渲染
 * （0.14.0 实测）。所以这里钉住四件事：
 *   1. 垫片能跑，`__dirname` 指向**垫片所在目录**（photon 靠它找并排的 wasm）；
 *   2. `__dirname` / `__filename` 只从 `inject` 来，banner 里不许再出现；
 *   3. `require` 仍然由 banner 提供 —— esbuild 的 `__require` 只认自由变量，
 *      去掉它会得到 `Dynamic require of "child_process" is not supported`；
 *   4. 两个 bundle 脚本都这么写。
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  CJS_GLOBALS_SHIM_NAME,
  CJS_REQUIRE_BANNER,
  writeCjsGlobalsShim,
} from "./esm-cjs-globals.mjs";

const scriptsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

test("垫片导出 __filename / __dirname，且 __dirname 指向垫片目录", async () => {
  assert.doesNotMatch(CJS_REQUIRE_BANNER, /__dirname|__filename/u, "banner 只能注入 require");
  const dir = mkdtempSync(path.join(tmpdir(), "piforge-cjs-globals-"));
  try {
    const shim = writeCjsGlobalsShim(path.join(dir, "nested"));
    assert.equal(path.basename(shim), CJS_GLOBALS_SHIM_NAME);
    const globals = await import(`file://${shim.replace(/\\/gu, "/")}`);
    // `new URL(".", …)` 自带尾部路径分隔符，`path.join(__dirname, "x")` 照样对。
    assert.equal(path.resolve(globals.__dirname), path.resolve(path.join(dir, "nested")));
    assert.equal(path.resolve(globals.__filename), path.resolve(shim));
    // 垫片故意不导出 require：那会把 esbuild 的 `__require` 帮手带偏。
    assert.equal(globals.require, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("两个 bundle 脚本：__dirname 走 inject、require 走单行 banner", () => {
  for (const script of ["bundle-pi-core.mjs", "bundle-agent-host.mjs"]) {
    const source = readFileSync(path.join(scriptsDir, "scripts", script), "utf8");
    assert.match(source, /inject: \[cjsGlobalsShim\]/u, `${script} 应该用 inject 注入 __dirname`);
    assert.match(source, /banner: \{ js: CJS_REQUIRE_BANNER \}/u, `${script} 的 banner 只留 require`);
    assert.doesNotMatch(
      source,
      /const __dirname = /u,
      `${script} 不能再把 __dirname 写进 banner：顶层 const 会与内联依赖的同名声明冲突`,
    );
  }
});
