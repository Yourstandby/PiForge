import test from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  compareVersions,
  piCoreIsBundled,
  readInstalledPiVersionFromDisk,
  readLocalPiVersion,
} from "./upstream-version.ts";

// 宿主进程会设当前生效核心版本，覆盖掉构建注入 / 磁盘兜底；测试只关心后者。
delete process.env.PIFORGE_PI_CORE_ACTIVE_VERSION;

test("compareVersions orders semver cores", () => {
  assert.ok(compareVersions("1.3.0", "1.1.0") > 0);
  assert.ok(compareVersions("1.1.0", "1.3.0") < 0);
  assert.equal(compareVersions("1.1.0", "1.1.0"), 0);
  assert.ok(compareVersions("1.10.0", "1.9.9") > 0);
});

test("readLocalPiVersion returns installed SDK version", async () => {
  const version = await readLocalPiVersion();
  assert.match(version, /^\d+\.\d+\.\d+/);
});

test("piCoreIsBundled 只在构建注入版本时为 true", () => {
  // 设置页用它区分「打包版（核心编进 bundle，只能升应用）」与 dev 模式。
  assert.equal(piCoreIsBundled(), false);
  process.env.PIFORGE_PI_CORE_VERSION = "1.8.0";
  try {
    assert.equal(piCoreIsBundled(), true);
  } finally {
    delete process.env.PIFORGE_PI_CORE_VERSION;
  }
});

test("readLocalPiVersion prefers the build-injected version", async () => {
  // 打包版没磁盘 package.json、SDK 的 VERSION 也退化成 "0.0.0" 时，只能靠
  // esbuild define 注入的这个常量；"0.0.0" 这种占位值必须被拒。
  process.env.PIFORGE_PI_CORE_VERSION = "9.9.9";
  try {
    assert.equal(await readLocalPiVersion(), "9.9.9");
    process.env.PIFORGE_PI_CORE_VERSION = "0.0.0";
    assert.notEqual(await readLocalPiVersion(), "0.0.0");
  } finally {
    delete process.env.PIFORGE_PI_CORE_VERSION;
  }
});

test("readLocalPiVersion survives a packaged layout without the package on disk", async () => {
  // 打包版把 SDK 内联进 agent-host bundle，磁盘上没有 pi-coding-agent/package.json；
  // 这时必须靠 SDK 自报的 VERSION，否则设置页一直显示 unknown。
  const emptyRoot = join(tmpdir(), `piforge-no-pi-core-${process.pid}`);
  assert.equal(readInstalledPiVersionFromDisk(emptyRoot), null);
  const version = await readLocalPiVersion(emptyRoot);
  assert.match(version, /^\d+\.\d+\.\d+/);
});
