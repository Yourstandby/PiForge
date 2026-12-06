import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ALLOW_RAW_ENV, ENTRY_SCRIPTS, checkNodeEnv } from "../check-node-env.mjs";
import {
  DEFAULT_DEV_SERVER_HEAP_MB,
  DEFAULT_HEAP_MB,
  HEAP_FLOOR_MARKER,
  MIN_SAFE_HEAP_MB,
  devServerHeapMb,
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

test("devServerHeapMb 有自己的、更小的堆顶，别回退到构建用的 6 GB", () => {
  assert.ok(DEFAULT_DEV_SERVER_HEAP_MB < DEFAULT_HEAP_MB, "开发服务器堆顶必须小于构建堆顶");
  assert.equal(devServerHeapMb({}), DEFAULT_DEV_SERVER_HEAP_MB);
  assert.equal(devServerHeapMb({ PIFORGE_DEV_HEAP_MB: "4096" }), 4096);
  assert.equal(devServerHeapMb({ PIFORGE_DEV_HEAP_MB: "nope" }), DEFAULT_DEV_SERVER_HEAP_MB);
  // 全局旋钮不得影响开发服务器：PIFORGE_HEAP_MB=192 也不该把 next dev 压成小堆
  assert.equal(devServerHeapMb({ PIFORGE_HEAP_MB: "192" }), DEFAULT_DEV_SERVER_HEAP_MB);
  assert.match(nodeChildEnv({}, { heapMb: devServerHeapMb({}) }).NODE_OPTIONS, /--max-old-space-size=3072$/);
});

test("回归：dev.mjs 起 Next.js 时必须显式给 devServerHeapMb", () => {
  const source = readFileSync(path.join(repoRoot, "scripts", "dev.mjs"), "utf8");
  assert.match(source, /devServerHeapMb\(process\.env\)/, "dev.mjs 没取开发服务器堆顶");
  assert.match(source, /heapMb: devHeapMb/, "dev.mjs 起 Next.js 时没带上开发服务器堆顶");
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

/**
 * 只会绿、不会红的守卫等于没有：用临时夹具证明三层各自被破坏时它真的会红，
 * 且"包过 env / 白名单"这两种合法情形不会误报。
 */
function makeFixture({ npmrc = "node-options=--max-old-space-size=6144\n", entryBody = "ensureHeapFloor();\n", entries = ENTRY_SCRIPTS, scripts = {} } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "piforge-node-env-"));
  if (npmrc !== null) writeFileSync(path.join(root, ".npmrc"), npmrc);
  const files = { ...Object.fromEntries(entries.map((rel) => [rel, entryBody])), ...scripts };
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(root, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, body);
  }
  return root;
}

function withFixture(options, assertions) {
  const root = makeFixture(options);
  try {
    assertions(checkNodeEnv(root), root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("守卫：健康的夹具零问题", () => {
  withFixture({}, (problems) => assert.deepEqual(problems, []));
});

test("守卫：第 1 层（.npmrc）被破坏会红", () => {
  withFixture({ npmrc: null }, (problems) => assert.match(problems.join("\n"), /\.npmrc 不存在/));
  withFixture({ npmrc: "# 空\n" }, (problems) => assert.match(problems.join("\n"), /缺 node-options=/));
  withFixture({ npmrc: "node-options=--enable-source-maps\n" }, (problems) =>
    assert.match(problems.join("\n"), /没给 --max-old-space-size/),
  );
  withFixture({ npmrc: "node-options=--max-old-space-size=2048\n" }, (problems) =>
    assert.match(problems.join("\n"), /2048MB < 4096MB/),
  );
});

test("守卫：第 2 层（入口自愈）被破坏会红", () => {
  withFixture({ entryBody: "// 忘了 ensureHeapFloor\n" }, (problems) => {
    assert.equal(problems.length, ENTRY_SCRIPTS.length);
    assert.match(problems[0], /没调 ensureHeapFloor\(\)/);
  });
  withFixture({ entries: ENTRY_SCRIPTS.filter((rel) => !rel.endsWith("dev.mjs")) }, (problems) => {
    assert.equal(problems.length, 1);
    assert.match(problems[0], /入口脚本不存在：scripts\/dev\.mjs/);
  });
});

test("守卫：第 3 层（子进程裸继承 env）被破坏会红，包过则不误报", () => {
  const raw = 'import { spawn } from "node:child_process";\nspawn(process.execPath, ["x.mjs"], { env: { ...process.env } });\n';
  withFixture({ scripts: { "scripts/new-tool.mjs": raw } }, (problems) => {
    assert.equal(problems.length, 1);
    assert.match(problems[0], /scripts\/new-tool\.mjs:2 spawn 时裸继承 process\.env/);
  });

  const wrapped =
    'import { spawn } from "node:child_process";\nimport { nodeChildEnv } from "./lib/node-env.mjs";\n' +
    'spawn(process.execPath, ["x.mjs"], { env: nodeChildEnv({ ...process.env }) });\n';
  withFixture({ scripts: { "scripts/new-tool.mjs": wrapped } }, (problems) => assert.deepEqual(problems, []));

  const allowed = ALLOW_RAW_ENV.keys().next().value;
  withFixture({ scripts: { [allowed]: raw } }, (problems) => assert.deepEqual(problems, []));

  // 白名单不能烂掉：里面的文件必须真实存在
  for (const rel of ALLOW_RAW_ENV.keys()) {
    assert.ok(existsSync(path.join(repoRoot, rel)), `白名单指向不存在的文件：${rel}`);
  }
});
