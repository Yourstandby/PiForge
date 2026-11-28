import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_HEAP_MB,
  HEAP_FLOOR_MARKER,
  MIN_SAFE_HEAP_MB,
  ensureHeapFloor,
  heapLimitMb,
  heapMbFromEnv,
  nodeChildEnv,
  sanitizeNodeOptions,
  stripHeapFlags,
} from "./node-env.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

test("stripHeapFlags 只剥内存类 flag", () => {
  assert.equal(stripHeapFlags("--enable-source-maps --max-old-space-size=192 --max-semi-space-size=4"), "--enable-source-maps");
  assert.equal(stripHeapFlags("--max-heap-size=64"), "");
  assert.equal(stripHeapFlags(""), "");
});

test("sanitizeNodeOptions 全剥光时删掉 NODE_OPTIONS 键", () => {
  assert.deepEqual(sanitizeNodeOptions({ NODE_OPTIONS: "--max-old-space-size=192", PATH: "/bin" }), { PATH: "/bin" });
  assert.deepEqual(sanitizeNodeOptions({ NODE_OPTIONS: "--max-old-space-size=192 --enable-source-maps" }), {
    NODE_OPTIONS: "--enable-source-maps",
  });
  assert.deepEqual(sanitizeNodeOptions({}), {});
});

test("nodeChildEnv 把宿主的小堆换成大堆，其余 flag 保留", () => {
  const env = nodeChildEnv({ NODE_OPTIONS: "--max-old-space-size=192 --enable-source-maps" });
  assert.equal(env.NODE_OPTIONS, `--enable-source-maps --max-old-space-size=${DEFAULT_HEAP_MB}`);
  const bare = nodeChildEnv({ PATH: "/bin" });
  assert.equal(bare.NODE_OPTIONS, `--max-old-space-size=${DEFAULT_HEAP_MB}`);
  // 入参不被改写（多脚本共享 process.env 时最容易被踩）
  const input = { NODE_OPTIONS: "--max-old-space-size=192" };
  nodeChildEnv(input);
  assert.equal(input.NODE_OPTIONS, "--max-old-space-size=192");
});

test("nodeChildEnv / heapMbFromEnv 尊重 PIFORGE_HEAP_MB", () => {
  assert.equal(heapMbFromEnv({}), DEFAULT_HEAP_MB);
  assert.equal(heapMbFromEnv({ PIFORGE_HEAP_MB: "8192" }), 8192);
  assert.equal(heapMbFromEnv({ PIFORGE_HEAP_MB: "nope" }), DEFAULT_HEAP_MB);
  assert.match(nodeChildEnv({ PIFORGE_HEAP_MB: "2048" }).NODE_OPTIONS, /--max-old-space-size=2048$/);
  assert.ok(MIN_SAFE_HEAP_MB <= DEFAULT_HEAP_MB);
});

test("ensureHeapFloor：堆够大 / 显式要小堆 / 已重启过都不重开", () => {
  // 显式传 execArgv: []：测试进程自己可能就带 --max-old-space-size（见 npm run 的 node-options）
  assert.equal(ensureHeapFloor({ floorMb: 1, execArgv: [] }).reason, "heap-ok");
  assert.equal(
    ensureHeapFloor({ env: { PIFORGE_HEAP_MB: "256" }, floorMb: DEFAULT_HEAP_MB, execArgv: [] }).reason,
    "explicit-heap",
  );
  assert.equal(
    ensureHeapFloor({ env: { [HEAP_FLOOR_MARKER]: "1" }, floorMb: 1e6, execArgv: [] }).reason,
    "already-restarted",
  );
  assert.equal(ensureHeapFloor({ floorMb: 1e6, execArgv: ["--max-old-space-size=256"] }).reason, "explicit-heap");
  assert.equal(ensureHeapFloor({ floorMb: 1, execArgv: ["--enable-source-maps"] }).reason, "heap-ok");
  assert.ok(heapLimitMb() > 0);
});

test("ensureHeapFloor：堆不够时带大堆重开，且带防重入标记", () => {
  const calls = [];
  const result = ensureHeapFloor({
    env: { NODE_OPTIONS: "--max-old-space-size=192" },
    floorMb: 1e6,
    argv: ["node", "/repo/scripts/x.mjs", "--flag"],
    execPath: "/fake/node",
    execArgv: [],
    spawn: (execPath, args, options) => {
      calls.push({ execPath, args, options });
      return { status: 0 };
    },
  });
  assert.equal(result.restarted, true);
  assert.equal(result.status, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].execPath, "/fake/node");
  assert.deepEqual(calls[0].args, [`--max-old-space-size=${1e6}`, "/repo/scripts/x.mjs", "--flag"]);
  assert.equal(calls[0].options.env[HEAP_FLOOR_MARKER], "1");
  assert.match(calls[0].options.env.NODE_OPTIONS, new RegExp(`--max-old-space-size=${1e6}`));
  assert.doesNotMatch(calls[0].options.env.NODE_OPTIONS, /192/);
});

test("check-node-env 守卫在当前仓库上是绿的（.npmrc / 入口自愈 / 子进程 env 三层）", () => {
  const result = spawnSync(process.execPath, [path.join(repoRoot, "scripts", "check-node-env.mjs")], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /三层防线 OK/);
});
