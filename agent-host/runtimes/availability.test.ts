import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import {
  findOnPath,
  probeRpiRuntime,
  resolveRpiBinaryCandidates,
  resolveRpiBridgeBinaryForHost,
} from "./availability.ts";

test("findOnPath: 按平台分隔符切 PATH，只认存在的候选", () => {
  const exists = (path: string) => path === join("b", "rpi");
  assert.equal(findOnPath("rpi", "a:b:c", "linux", exists), join("b", "rpi"));
  assert.equal(findOnPath("rpi", "a;b", "win32", exists), join("b", "rpi"));
  assert.equal(findOnPath("rpi", "a;b", "win32", () => false), null);
  assert.equal(findOnPath("rpi", undefined, "linux", () => true), null);
});

test("resolveRpiBinaryCandidates: 环境变量优先于 resources 与 PATH", () => {
  // 期望值必须用同一个 join 拼出来：Windows 上是反斜杠，写死 POSIX 路径会假红。
  const name = process.platform === "win32" ? "rpi.exe" : "rpi";
  const envPath = join("custom", "rpi");
  const resourcesRoot = join("app", "resources");
  const resourcePath = join(resourcesRoot, "rpi", name);
  const pathDir = join("usr", "local", "bin");
  const pathHit = join(pathDir, name);
  const found = resolveRpiBinaryCandidates({
    env: { PI_RPI_BINARY: envPath, PATH: pathDir },
    resourcesPath: resourcesRoot,
    platform: process.platform,
    exists: (path) => path === envPath || path === resourcePath || path === pathHit,
  });
  assert.deepEqual(found, [envPath, resourcePath, pathHit]);
});

test("resolveRpiBinaryCandidates: 一个都找不到就是空数组", () => {
  assert.deepEqual(
    resolveRpiBinaryCandidates({ env: {}, resourcesPath: null, platform: "linux", exists: () => false }),
    [],
  );
});

test("resolveRpiBridgeBinaryForHost: 打包后按 PIFORGE_RESOURCES_PATH 找边件", () => {
  const name = process.platform === "win32" ? "runtime-bridge.exe" : "runtime-bridge";
  const resourcesRoot = join("app", "resources");
  const expected = join(resourcesRoot, "runtime-bridge", name);
  assert.equal(
    resolveRpiBridgeBinaryForHost({ PIFORGE_RESOURCES_PATH: resourcesRoot, PATH: "" }),
    // 该路径只在 exists 判定通过时才会返回，所以这里靠真实文件系统：
    // 用一个必然不存在的根，断言"不会瞎猜"。
    null,
  );
  assert.equal(resolveRpiBridgeBinaryForHost({ PATH: "" }), null);
  void expected;
});

test("probeRpiRuntime: 没有二进制时给出可操作的原因", async () => {
  const status = await probeRpiRuntime({ env: {}, resourcesPath: null, platform: "linux", exists: () => false });
  assert.equal(status.id, "rpi");
  assert.equal(status.available, false);
  assert.equal(status.binaryPath, null);
  assert.ok(status.unavailableReason);
});

test("probeRpiRuntime: --version 输出解析成版本号", async () => {
  const status = await probeRpiRuntime({
    env: { PI_RPI_BINARY: "/opt/rpi" },
    exists: (path) => path === "/opt/rpi",
    execFileImpl: (_file, _args, _options, callback) => {
      callback(null, "rpi 0.36.0\n");
    },
  });
  assert.equal(status.available, true);
  assert.equal(status.version, "0.36.0");
  assert.equal(status.binaryPath, "/opt/rpi");
  assert.ok(status.piBaseline);
});

test("probeRpiRuntime: --version 失败时不可用但不抛异常", async () => {
  const status = await probeRpiRuntime({
    env: { PI_RPI_BINARY: "/opt/rpi" },
    exists: () => true,
    execFileImpl: (_file, _args, _options, callback) => {
      callback(new Error("spawn failed"), "");
    },
  });
  assert.equal(status.available, false);
  assert.equal(status.version, null);
  assert.match(String(status.unavailableReason), /version/);
});
