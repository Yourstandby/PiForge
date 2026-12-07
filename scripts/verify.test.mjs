import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_HEAP_MB,
  PROFILES,
  STEPS,
  dirtyGroups,
  groupOf,
  isGeneratedFile,
  parseScriptArgs,
  pickTestsForFiles,
  resolveNpmScript,
  resolveProfile,
  sanitizeNodeOptions,
  shouldRunStep,
  stepCommand,
} from "./lib/verify-steps.mjs";

test("resolveProfile 展开成步骤对象并保持顺序", () => {
  const ids = resolveProfile("fast").map((step) => step.id);
  assert.deepEqual(ids, ["node-env", "lint", "typecheck", "sdk-imports"]);
  assert.ok(resolveProfile("full").every((step) => typeof step.title === "string"));
});

test("每个档位引用的步骤都存在", () => {
  for (const [name, profile] of Object.entries(PROFILES)) {
    for (const id of profile.steps) {
      assert.ok(STEPS[id], `${name} 引用不存在的步骤 ${id}`);
    }
  }
});

test("groupOf 按目录归组，未知路径进 other", () => {
  assert.equal(groupOf("agent-host/index.ts"), "agent-host");
  assert.equal(groupOf("contract\\protocol.ts"), "contract");
  assert.equal(groupOf("components/rail.tsx"), "ui");
  assert.equal(groupOf("package.json"), "config");
  assert.equal(groupOf("next.config.ts"), "config");
  assert.equal(groupOf("docs/readme.md"), "other");
  assert.equal(groupOf("lib/foo/bar.ts"), "lib");
});

test("dirtyGroups 去重排序", () => {
  assert.deepEqual(dirtyGroups(["lib/a.ts", "agent-host/b.ts", "lib/c.ts"]), ["agent-host", "lib"]);
});

test("shouldRunStep：通配步骤总是跑，agent-host 只在相关目录改动时跑", () => {
  const wildcard = { groups: ["*"] };
  const agentHost = { groups: ["agent-host", "contract"] };
  assert.equal(shouldRunStep(wildcard, []), true);
  assert.equal(shouldRunStep(agentHost, ["lib"]), false);
  assert.equal(shouldRunStep(agentHost, ["contract"]), true);
  assert.equal(shouldRunStep({ ...agentHost, skipWhenClean: true }, []), false);
});

test("闸门档位不按改动门控：0 个改动也要跑 agent-host（否则「全量绿」是假绿）", () => {
  const agentHost = { groups: ["agent-host", "contract"] };
  assert.equal(shouldRunStep(agentHost, [], { gate: true }), false);
  assert.equal(shouldRunStep(agentHost, [], { gate: false }), true);
  assert.equal(shouldRunStep({ ...agentHost, skipWhenClean: true }, [], { gate: false }), true);
});

test("pickTestsForFiles 第一档：同名同目录 test", () => {
  const exists = new Set(["lib/ansi.test.ts", "agent-host/host.test.ts"]);
  assert.deepEqual(
    pickTestsForFiles(["lib/ansi.ts", "lib/other.ts", "agent-host/host.ts", "docs/x.md"], { exists: (rel) => exists.has(rel) }),
    ["agent-host/host.test.ts", "lib/ansi.test.ts"],
  );
  assert.deepEqual(pickTestsForFiles(["lib/new.test.ts"], () => false), ["lib/new.test.ts"]);
  assert.deepEqual(pickTestsForFiles(["package.json"], () => true), []);
});

test("pickTestsForFiles 第二档：没有同名 test 时跑同目录全部 test（不然会假绿）", () => {
  const listTests = () => ["lib/foo.test.ts", "lib/bar.test.ts", "scripts/x.test.mjs", "lib/sub/deep.test.ts"];
  assert.deepEqual(pickTestsForFiles(["lib/foo.ts"], { exists: () => false, listTests }), ["lib/bar.test.ts", "lib/foo.test.ts"]);
});

test("pickTestsForFiles 第三档：同目录也没有 test 时按反向引用找", () => {
  const listTests = () => ["app/api/x.test.ts"];
  assert.deepEqual(
    pickTestsForFiles(["middleware.ts"], { exists: () => false, listTests, grepImporters: (stem) => (stem === "middleware" ? ["middleware.test.ts"] : []) }),
    ["middleware.test.ts"],
  );
  // 目录里确实有 test 时不再往第三档降（避免把全仓库 test 拉进来）
  assert.deepEqual(
    pickTestsForFiles(["lib/a.ts"], { exists: () => false, listTests: () => ["lib/a.test.ts"], grepImporters: () => ["elsewhere.test.ts"] }),
    ["lib/a.test.ts"],
  );
});

test("parseScriptArgs 处理引号、方括号 glob 和跨平台路径", () => {
  assert.deepEqual(parseScriptArgs(`node --test "lib/**/*.test.ts" "app/api/sessions/[[]id]/routes.test.ts"`), [
    "node",
    "--test",
    "lib/**/*.test.ts",
    "app/api/sessions/[[]id]/routes.test.ts",
  ]);
  assert.deepEqual(parseScriptArgs("  node   a.mjs  "), ["node", "a.mjs"]);
  assert.throws(() => parseScriptArgs('node "unclosed'), /unbalanced quote/);
});

test("resolveNpmScript 展开 npm run 链且不依赖 npm 本体", () => {
  const pkg = {
    scripts: {
      "build:agent-host": "node scripts/build-agent-host.mjs",
      chain: "npm run build:agent-host && node scripts/x.mjs",
      loop: "npm run loop",
    },
  };
  assert.deepEqual(resolveNpmScript(pkg, "build:agent-host"), [["node", "scripts/build-agent-host.mjs"]]);
  assert.deepEqual(resolveNpmScript(pkg, "chain"), [
    ["node", "scripts/build-agent-host.mjs"],
    ["node", "scripts/x.mjs"],
  ]);
  assert.throws(() => resolveNpmScript(pkg, "loop"), /circular/);
  assert.throws(() => resolveNpmScript(pkg, "missing"), /missing npm script/);
});

test("sanitizeNodeOptions 剥掉小堆上限（pi 宿主给的是 192MB，会让 tsc FATAL）", () => {
  const env = { NODE_OPTIONS: "--max-old-space-size=192 --max-semi-space-size=4 --enable-source-maps" };
  assert.deepEqual(sanitizeNodeOptions(env), { NODE_OPTIONS: "--enable-source-maps" });
  const onlyHeap = sanitizeNodeOptions({ NODE_OPTIONS: "--max-old-space-size=192", PATH: "/bin" });
  assert.deepEqual(onlyHeap, { PATH: "/bin" });
  assert.equal("NODE_OPTIONS" in onlyHeap, false);
  assert.deepEqual(sanitizeNodeOptions({}), {});
});

test("stepCommand：tsc 显式给大堆，test-changed 把 glob 换成具体文件", () => {
  const node = "/usr/bin/node";
  const pkg = { scripts: { test: 'node --test --test-force-exit "lib/**/*.test.ts"' } };
  const base = { repoRoot: "/repo", node, pkg, changed: [], env: {} };

  const tsc = stepCommand({ kind: "tsc" }, { ...base });
  assert.deepEqual(tsc.argv, [[`--max-old-space-size=${DEFAULT_HEAP_MB}`, "node_modules/typescript/bin/tsc", "--noEmit"]]);
  assert.equal(tsc.file, node);

  // node --test 的每个测试文件子进程都继承 NODE_OPTIONS，执行器也要抬堆（见 node-env.mjs）
  const full = stepCommand({ kind: "test" }, { ...base });
  assert.deepEqual(full.argv, [[`--max-old-space-size=${DEFAULT_HEAP_MB}`, "--test-reporter=spec", "--test", "--test-force-exit", "lib/**/*.test.ts"]]);

  const changed = stepCommand({ kind: "test-changed" }, { ...base, changed: ["lib/nothing.ts"] });
  assert.match(changed.skip, /没有关联 test/);

  const eslintChanged = stepCommand({ kind: "eslint-changed" }, { ...base, changed: ["lib/nothing.ts"] });
  assert.match(eslintChanged.skip, /没有改动的/);
});


test("产物目录不算改动：release-verify / tmp 里的上千个 chunk 不该进 eslint 的 argv", () => {
  // 实测现场：release-verify/win-unpacked/resources/static 下几千个 .js 让
  // `eslint ...<几千个路径>` 在 Windows 上直接 ENAMETOOLONG，--precommit 提交被卡死。
  assert.equal(isGeneratedFile("release-verify/win-unpacked/resources/static/a.js"), true);
  assert.equal(isGeneratedFile("tmp/verify/lint-changed.log"), true);
  assert.equal(isGeneratedFile("out/_next/static/chunks/a.js"), true);
  assert.equal(isGeneratedFile("lib/out-/weird.ts"), false);
  assert.equal(isGeneratedFile("lib/collab/attachment.ts"), false);
  assert.equal(isGeneratedFile("scripts/lib/verify-steps.mjs"), false);

  const base = { repoRoot: "/repo", node: "/usr/bin/node", pkg: { scripts: { test: "node --test lib/**/*.test.ts" } }, env: {} };
  const changed = ["release-verify/x/a.js", "tmp/y/b.js", "lib/collab/attachment.ts"];
  const command = stepCommand({ kind: "eslint-changed" }, { ...base, changed });
  assert.ok(!JSON.stringify(command).includes("release-verify/"), "产物目录不该出现在 lint argv 里");
  assert.ok(!JSON.stringify(command).includes("tmp/"), "临时目录不该出现在 lint argv 里");
});

test("pickTestsForFiles：产物里的 .js 不参与同名/同目录/反查", () => {
  const picked = pickTestsForFiles(["release-verify/x/chunk.js", "lib/foo.ts"], {
    exists: (file) => file === "lib/foo.test.ts",
    listTests: () => ["lib/foo.test.ts", "release-verify/x/chunk.test.js"],
    grepImporters: () => ["release-verify/x/chunk.test.js"],
  });
  assert.deepEqual(picked, ["lib/foo.test.ts"]);
});
test("stepCommand：npm-script 剥掉 argv[0] 的 node（否则 node 去找名为 node 的模块）", () => {
  const pkg = { scripts: { "check:sdk-imports": "node scripts/check-sdk-imports.mjs" } };
  const command = stepCommand({ kind: "npm-script", script: "check:sdk-imports" }, { repoRoot: "/repo", node: "/usr/bin/node", pkg, changed: [], env: {} });
  assert.deepEqual(command.argv, [["scripts/check-sdk-imports.mjs"]]);
  assert.equal(command.file, "/usr/bin/node");

  const odd = { scripts: { weird: "tsc --noEmit" } };
  assert.throws(() => stepCommand({ kind: "npm-script", script: "weird" }, { repoRoot: "/repo", node: "/usr/bin/node", pkg: odd, changed: [], env: {} }), /不是 node 命令/);
});
