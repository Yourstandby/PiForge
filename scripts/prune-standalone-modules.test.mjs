import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pruneStandaloneModules from "./prune-standalone-modules.mjs";

function withModules(files, run) {
  const root = mkdtempSync(join(tmpdir(), "piforge-prune-"));
  const standalone = join(root, "standalone");
  for (const file of files) {
    const full = join(standalone, "node_modules", file);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, "x".repeat(1024), "utf8");
  }
  try {
    run(standalone);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("白名单外的包整棵删掉，白名单内的文件留下", () => {
  withModules(
    [
      "quickjs-wasi/quickjs.wasm",
      "next/dist/index.js",
      "react-dom/index.js",
      "@earendil-works/pi-tui/native/win32/prebuilds/x.node",
      "@earendil-works/pi-coding-agent/dist/index.js",
    ],
    (standalone) => {
      const result = pruneStandaloneModules(standalone);
      const modules = join(standalone, "node_modules");
      assert.equal(existsSync(join(modules, "quickjs-wasi", "quickjs.wasm")), true);
      assert.equal(existsSync(join(modules, "@earendil-works", "pi-tui", "native", "win32", "prebuilds", "x.node")), true);
      assert.equal(existsSync(join(modules, "next")), false);
      assert.equal(existsSync(join(modules, "react-dom")), false);
      // pi-tui 只剩 native/，包里的纯 JS 也被裁掉。
      assert.equal(existsSync(join(modules, "@earendil-works", "pi-tui", "dist")), false);
      assert.equal(existsSync(join(modules, "@earendil-works", "pi-coding-agent")), false);
      assert.ok(result.removedBytes > 0);
    },
  );
});

test("打包链里确实接上了裁剪（否则 109MB 死重会悄悄回到包里）", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  for (const script of ["pack", "dist"]) {
    assert.match(pkg.scripts[script], /npm run prune:standalone/, `${script} 缺少 prune:standalone`);
  }
  assert.match(pkg.scripts["prune:standalone"], /prune-standalone-modules\.mjs/);
});

test("没有 node_modules 时是 no-op，不抛", () => {
  const root = mkdtempSync(join(tmpdir(), "piforge-prune-empty-"));
  try {
    const result = pruneStandaloneModules(join(root, "standalone"));
    assert.deepEqual(result, { removedBytes: 0, kept: [] });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("重复裁剪是幂等的", () => {
  withModules(["quickjs-wasi/quickjs.wasm", "next/index.js"], (standalone) => {
    pruneStandaloneModules(standalone);
    const second = pruneStandaloneModules(standalone);
    assert.equal(second.removedBytes, 0);
    assert.equal(existsSync(join(standalone, "node_modules", "quickjs-wasi", "quickjs.wasm")), true);
  });
});
