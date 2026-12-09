import assert from "node:assert/strict";
import test from "node:test";
import { INHERITED_HOST_ENV_KEYS, scrubInheritedHostEnv } from "./host-env-scrub.mjs";

test("宿主变量：ELECTRON_RUN_AS_NODE 必须被清掉（否则新 Electron 退化成纯 Node）", () => {
  const { env, removed } = scrubInheritedHostEnv({ ELECTRON_RUN_AS_NODE: "1", PATH: "/usr/bin" });
  assert.equal(env.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(env.PATH, "/usr/bin");
  assert.deepEqual(removed, ["ELECTRON_RUN_AS_NODE"]);
});

test("宿主变量：父 App 的 Host 管道与旧回退开关一并清掉", () => {
  const { env, removed } = scrubInheritedHostEnv({
    PIFORGE_AGENT_ENDPOINT: "\\\\.\\pipe\\piforge-agent-x",
    PIFORGE_AGENT_TOKEN: "secret",
    PIFORGE_USE_NEXT: "1",
    PIFORGE_RESOURCES_PATH: "D:/app/resources",
    PIFORGE_HEAP_MB: "4096",
  });
  assert.equal(env.PIFORGE_AGENT_ENDPOINT, undefined);
  assert.equal(env.PIFORGE_AGENT_TOKEN, undefined);
  assert.equal(env.PIFORGE_USE_NEXT, undefined);
  assert.equal(env.PIFORGE_RESOURCES_PATH, undefined);
  assert.deepEqual(removed.sort(), [
    "PIFORGE_AGENT_ENDPOINT",
    "PIFORGE_AGENT_TOKEN",
    "PIFORGE_RESOURCES_PATH",
    "PIFORGE_USE_NEXT",
  ]);
});

test("宿主变量：keep 时原样保留（受管进程 / 度量脚本要复用宿主 Host）", () => {
  const input = { ELECTRON_RUN_AS_NODE: "1", PIFORGE_AGENT_TOKEN: "secret" };
  const { env, removed } = scrubInheritedHostEnv(input, { keep: true });
  assert.deepEqual(env, input);
  assert.deepEqual(removed, []);
});

test("宿主变量：不碰其他 PIFORGE_*（堆上限、dev watch 之类要留给调用方）", () => {
  const { env } = scrubInheritedHostEnv({ PIFORGE_HEAP_MB: "6144", PIFORGE_DEV_WATCH: "0" });
  assert.equal(env.PIFORGE_HEAP_MB, "6144");
  assert.equal(env.PIFORGE_DEV_WATCH, "0");
});

test("宿主变量：stdin 护栏键也在清理表里（宿主注入的 =1 会让 host 挂死）", () => {
  const stdinKey = "PIFORGE_HOST" + "_STDIN" + "_CONTROL";
  assert.ok(INHERITED_HOST_ENV_KEYS.includes(stdinKey));
  assert.equal(scrubInheritedHostEnv({ [stdinKey]: "1" }).env[stdinKey], undefined);
});
