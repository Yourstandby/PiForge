import test from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  compareVersions,
  readInstalledPiVersionFromDisk,
  readLocalPiVersion,
} from "./upstream-version.ts";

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

test("readLocalPiVersion survives a packaged layout without the package on disk", async () => {
  // 打包版把 SDK 内联进 agent-host bundle，磁盘上没有 pi-coding-agent/package.json；
  // 这时必须靠 SDK 自报的 VERSION，否则设置页一直显示 unknown。
  const emptyRoot = join(tmpdir(), `piforge-no-pi-core-${process.pid}`);
  assert.equal(readInstalledPiVersionFromDisk(emptyRoot), null);
  const version = await readLocalPiVersion(emptyRoot);
  assert.match(version, /^\d+\.\d+\.\d+/);
});
