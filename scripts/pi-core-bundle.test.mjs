import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { PI_CORE_ENTRIES, PI_CORE_SPECIFIERS, PI_CORE_HOST_API } from "./lib/pi-core-entries.mjs";

const projectRoot = process.cwd();

test("pi-core 条目表覆盖 host 里所有 @earendil-works 运行期 import", () => {
  // 漏一条的后果：那个包被 esbuild 内联回 host.mjs，于是运行期存在两份实例
  // （ModelRegistry / 配置单例分裂），而升级核心时它也不会跟着换。
  const sources = [];
  for (const dir of ["agent-host", "lib", "app"]) collect(join(projectRoot, dir), sources);
  const used = new Set();
  for (const file of sources) {
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(/from\s+"(@earendil-works\/[^"]+)"/gu)) used.add(match[1]);
    for (const match of source.matchAll(/import\("(@earendil-works\/[^"]+)"\)/gu)) used.add(match[1]);
  }
  const mapped = new Set(Object.keys(PI_CORE_SPECIFIERS));
  const missing = [...used].filter((specifier) => !mapped.has(specifier));
  // type-only / 深层路径（dist/…）不参与运行期模块图，允许不在表里。
  const runtime = missing.filter((specifier) => !/\/(dist|package)(\/|$)/u.test(specifier));
  assert.deepEqual(runtime, [], `这些 specifier 没有 pi-core 入口：${runtime.join(", ")}`);
});

test("pi-core 产物自洽（构建过才检查）", () => {
  const outDir = join(projectRoot, "agent-host", "bundle", "pi-core");
  if (!existsSync(join(outDir, "core.mjs"))) {
    test.skip?.("未构建 agent-host/bundle，跳过产物断言");
    return;
  }
  for (const name of Object.keys(PI_CORE_ENTRIES)) {
    assert.ok(existsSync(join(outDir, `${name}.mjs`)), `缺入口 ${name}.mjs`);
  }
  const meta = JSON.parse(readFileSync(join(outDir, "meta.json"), "utf8"));
  assert.equal(meta.hostApi, PI_CORE_HOST_API);
  assert.match(meta.core, /^\d+\.\d+\.\d+/u);
});

function collect(dir, out) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "bundle" || entry.name === "dist") continue;
      collect(full, out);
    } else if (/\.(ts|tsx|mjs|js)$/u.test(entry.name) && !/\.test\./u.test(entry.name)) {
      out.push(full);
    }
  }
}
