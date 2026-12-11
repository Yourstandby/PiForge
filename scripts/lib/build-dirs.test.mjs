import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildDirs, buildTag } from "./build-dirs.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

test("未设 tag 时路径与历史完全一致（打包链路零影响）", () => {
  const dirs = buildDirs(repoRoot, {});
  assert.equal(dirs.tag, "");
  assert.equal(dirs.suffix, "");
  assert.equal(dirs.out, path.join(repoRoot, "out"));
  assert.equal(dirs.nextStatic, path.join(repoRoot, ".next-static"));
  assert.equal(dirs.agentHostDist, path.join(repoRoot, "agent-host", "dist"));
  assert.equal(dirs.agentHostBundle, path.join(repoRoot, "agent-host", "bundle"));
});

test("设了 tag 时各目录互不重叠", () => {
  const a = buildDirs(repoRoot, { PIFORGE_BUILD_TAG: "a" });
  const b = buildDirs(repoRoot, { PIFORGE_BUILD_TAG: "b" });
  assert.notEqual(a.out, b.out);
  assert.notEqual(a.nextStatic, b.nextStatic);
  assert.ok(a.out.endsWith("out-a"));
  assert.ok(b.nextStatic.endsWith(".next-static-b"));
  assert.ok(a.agentHostDist.endsWith(path.join("agent-host", "dist-a")));
});

test("tag 被清洗：路径分隔符/空格/点被剥掉，长度截断", () => {
  assert.equal(buildTag({ PIFORGE_BUILD_TAG: "  ../evil/path  " }), "evilpath");
  assert.equal(buildTag({ PIFORGE_BUILD_TAG: "a b\tc" }), "abc");
  assert.equal(buildTag({ PIFORGE_BUILD_TAG: "x".repeat(64) }).length, 32);
  assert.equal(buildTag({}), "");
  const dirs = buildDirs(repoRoot, { PIFORGE_BUILD_TAG: "../x" });
  assert.ok(dirs.out.startsWith(repoRoot));
});

test("next.config.ts 把 Turbopack root 钉在项目根（standalone 构建的 tailwind 解析依赖它）", () => {
  const source = readFileSync(path.join(repoRoot, "next.config.ts"), "utf8");
  // 少了这条，turbopack 会把 root 探测到父目录，`@import "tailwindcss"` 解析失败。
  assert.match(source, /turbopack: \{ root: projectRoot \}/);
  // webpack / tracing 那条路径用 outputFileTracingRoot 推断项目根，同样不能漏。
  assert.match(source, /outputFileTracingRoot: projectRoot/);
});

test("next.config.ts 的 distDir 与 build-dirs 用同一套 tag 规则（防漂移）", () => {
  const source = readFileSync(path.join(repoRoot, "next.config.ts"), "utf8");
  assert.match(source, /PIFORGE_BUILD_TAG/);
  assert.match(source, /replace\(\/\[\^A-Za-z0-9_-\]\/g, ""\)\.slice\(0, 32\)/);
  assert.match(source, /distDir: staticExport \? `\.next-static\$\{BUILD_SUFFIX\}`/);
});
