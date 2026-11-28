/**
 * `scripts/verify.mjs` 的步骤定义与纯函数：单点真相。
 *
 * 为什么要有这个文件：CI（`.github/workflows/ci.yml`）、本地提交前、并行会话
 * 的自查，原本各写一份命令，任何一处改动都要抄三遍，漂移了没人发现。这里只留
 * 一份步骤表，`verify.mjs` 负责执行、`verify.test.mjs` 负责锁行为。
 *
 * 设计取舍（一晚方案刻意保守）：
 *   - 步骤**串行**执行。tsc / eslint / node --test 都是内存大户，并行只会互相挤爆
 *     （本项目 pi 宿主就给子进程设了 `NODE_OPTIONS=--max-old-space-size=192`）。
 *   - `--changed` 的测试映射只做「同名同目录」，不做 import 图反向依赖。
 *     宁可少跑，也不假装跑全了 —— 拿不准就 `--full`。
 */
import { existsSync as fsExists } from "node:fs";
import path from "node:path";

/** 每一步：title / kind / groups / kind 相关字段。 */
export const STEPS = {
  // 堆上限防线（.npmrc / 入口自愈 / 子进程 env）—— 秒级，放第一位：它坏了后面全是假红。
  "node-env": { title: "node 堆上限防线", kind: "npm-script", script: "check:node-env", groups: ["*"] },
  lint: { title: "eslint .", kind: "eslint", groups: ["*"] },
  "lint-changed": { title: "eslint (改动文件)", kind: "eslint-changed", groups: ["*"] },
  typecheck: { title: "tsc --noEmit", kind: "tsc", groups: ["*"] },
  "sdk-imports": {
    title: "SDK 边界",
    kind: "npm-script",
    script: "check:sdk-imports",
    groups: ["*"],
  },
  test: { title: "node --test (全量)", kind: "test", groups: ["*"] },
  "test-changed": { title: "node --test (改动相关)", kind: "test-changed", groups: ["*"] },
  "agent-host": {
    title: "agent-host 构建",
    kind: "npm-script",
    script: "build:agent-host",
    groups: ["agent-host", "contract"],
  },
  "agent-host-if-dirty": {
    title: "agent-host 构建 (按需)",
    kind: "npm-script",
    script: "build:agent-host",
    groups: ["agent-host", "contract"],
    skipWhenClean: true,
  },
  "smoke-agent-host": {
    title: "agent-host 冒烟",
    kind: "npm-script",
    script: "smoke:agent-host",
    groups: ["agent-host"],
  },
  "bundle-agent-host": { title: "agent-host 打包", kind: "npm-script", script: "bundle:agent-host", groups: ["agent-host"] },
  "smoke-extension-ui-bundled": {
    title: "扩展 UI 桥 (bundle)",
    kind: "npm-script",
    script: "smoke:extension-ui-bundled",
    groups: ["agent-host", "lib", "contract"],
  },
  "smoke-prefix-budget": { title: "前缀/缓存/token 护栏", kind: "npm-script", script: "smoke:prefix-budget", groups: ["*"] },
  "measure-increment": { title: "工具结果去重 A/B", kind: "npm-script", script: "measure:increment", groups: ["*"] },
  "measure-long-session": {
    title: "真实 30 轮会话",
    kind: "npm-script",
    script: "measure:long-session",
    groups: ["*"],
    requiresEnv: "DEEPSEEK_API_KEY",
  },
  scope: { title: "越界检查", kind: "script", file: "scripts/check-diff-scope.mjs", groups: ["*"] },
  "build-static": {
    title: "静态构建自检",
    kind: "script",
    file: "scripts/next-build.mjs",
    groups: ["app", "components", "ui", "lib", "config"],
  },
};

/** 档位：id → 步骤顺序 + 一句话说明。 */
export const PROFILES = {
  changed: {
    steps: ["node-env", "lint-changed", "typecheck", "sdk-imports", "test-changed", "agent-host-if-dirty"],
    desc: "默认：只跑改动相关（几秒到几十秒）",
  },
  fast: {
    steps: ["node-env", "lint", "typecheck", "sdk-imports"],
    desc: "保存前：lint + tsc + SDK 边界",
  },
  full: {
    steps: ["node-env", "lint", "typecheck", "sdk-imports", "test", "agent-host", "smoke-agent-host"],
    desc: "提交前 / 合并前：全量测试 + agent-host 构建 + 冒烟",
  },
  precommit: {
    steps: ["node-env", "scope", "lint-changed", "typecheck", "test-changed"],
    desc: "并行会话提交前：越界检查 + 快速验证",
  },
  ci: {
    steps: ["node-env", "lint", "typecheck", "sdk-imports", "test"],
    desc: "与 CI 一致的确定性档",
  },
  "ci-full": {
    steps: [
      "node-env",
      "lint",
      "typecheck",
      "sdk-imports",
      "test",
      "agent-host",
      "bundle-agent-host",
      "smoke-extension-ui-bundled",
      "smoke-prefix-budget",
      "measure-increment",
      "measure-long-session",
    ],
    desc: "CI token-guards：agent-host 打包 + token 护栏 + 真实会话（无 secret 自动跳过）",
  },
  prod: {
    steps: ["node-env", "lint", "typecheck", "test", "agent-host", "build-static"],
    desc: "本地出包前：全量验证 + 静态构建自检",
  },
};

export function resolveProfile(name) {
  const profile = PROFILES[name];
  if (!profile) {
    throw new Error(`unknown profile: ${name} (known: ${Object.keys(PROFILES).join(", ")})`);
  }
  return profile.steps.map((id) => {
    const step = STEPS[id];
    if (!step) throw new Error(`profile ${name} references unknown step: ${id}`);
    return { id, ...step };
  });
}

/**
 * 路径 → 组件分组。用于「改了 agent-host 才需要重建 agent-host」这类门控。
 * 顺序敏感：先匹配到的赢。
 */
const GROUP_PATTERNS = [
  [/^agent-host\//, "agent-host"],
  [/^contract\//, "contract"],
  [/^app\//, "app"],
  [/^(components|hooks|public)\//, "ui"],
  [/^electron\//, "electron"],
  [/^lib\//, "lib"],
  [/^scripts\//, "scripts"],
  [
    /^(next\.config\.ts|package\.json|package-lock\.json|tsconfig\.json|middleware\.ts|postcss\.config\.mjs|tailwind\.config\.ts|eslint\.config\.mjs)$/,
    "config",
  ],
];

export function groupOf(file) {
  const normalized = String(file).replace(/\\/g, "/");
  for (const [pattern, group] of GROUP_PATTERNS) {
    if (pattern.test(normalized)) return group;
  }
  return "other";
}

export function dirtyGroups(files) {
  return [...new Set(files.map(groupOf))].sort();
}

/**
 * `gate` 只在「按改动选步骤」的档位（changed / precommit）里为 true。
 * full / ci / ci-full / prod 是**闸门**档位：0 个改动文件也必须真跑 agent-host 构建和冒烟，
 * 否则「全量绿」只是假绿（第一版就踩了这个：--full 在干净工作区把 agent-host 跳过了）。
 */
export function shouldRunStep(step, groups, { gate = true } = {}) {
  if (!gate) return true;
  if (step.skipWhenClean && groups.length === 0) return false;
  if (step.groups.includes("*")) return true;
  return step.groups.some((group) => groups.includes(group));
}

const SOURCE_EXT = /\.(ts|tsx|mjs|cjs|js)$/;
const TEST_FILE = /\.test\.(ts|tsx|mjs|cjs|js)$/;

/**
 * 改动文件 → 应该跑哪些测试。三档逐级降级（宁可多跑几个，也不要「绿了但没测」）：
 *   1. 同名同目录 test（lib/foo.ts → lib/foo.test.ts）：最准；
 *   2. 同目录全部 test：覆盖「改了被多处引用的模块但没有同名 test」；
 *   3. 反向引用：grepImporters(stem) 命中的 test（跨目录引用）。
 * 依赖全部注入，纯函数可测。
 */
export function pickTestsForFiles(files, options = {}) {
  const deps = typeof options === "function" ? { exists: options } : options;
  const { exists = () => false, listTests = () => [], grepImporters = () => [], maxPicked = 200 } = deps;
  const picked = new Set();
  let allTests = null;
  const everyTest = () => {
    if (allTests === null) allTests = listTests().map((rel) => String(rel).replace(/\\/g, "/"));
    return allTests;
  };
  for (const file of files) {
    const normalized = String(file).replace(/\\/g, "/");
    if (!SOURCE_EXT.test(normalized)) continue;
    if (TEST_FILE.test(normalized)) {
      picked.add(normalized);
      continue;
    }
    const sibling = normalized.replace(SOURCE_EXT, (_, ext) => `.test.${ext}`);
    if (exists(sibling)) {
      picked.add(sibling);
      continue;
    }
    const slash = normalized.lastIndexOf("/");
    const dir = slash === -1 ? "" : normalized.slice(0, slash + 1);
    const stem = normalized.slice(slash + 1).replace(SOURCE_EXT, "");
    if (dir) {
      const sameDir = everyTest().filter((test) => test.startsWith(dir) && !test.slice(dir.length).includes("/"));
      if (sameDir.length > 0) {
        sameDir.forEach((test) => picked.add(test));
        continue;
      }
    }
    for (const importer of grepImporters(stem)) picked.add(String(importer).replace(/\\/g, "/"));
  }
  return [...picked].sort().slice(0, maxPicked);
}

/** 引号感知的 argv 切分（`package.json` 里的命令都是一行 shell 风格）。 */
export function parseScriptArgs(raw) {
  const argv = [];
  let current = "";
  let quote = null;
  let started = false;
  for (const ch of String(raw)) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\n") {
      if (started || current) {
        argv.push(current);
        current = "";
        started = false;
      }
      continue;
    }
    current += ch;
  }
  if (quote) throw new Error(`unbalanced quote: ${raw}`);
  if (started || current) argv.push(current);
  return argv;
}

/**
 * 把 `npm run x && npm run y` 展开成 argv 链，**完全避开 npm 本身**
 * （Windows 上 spawnSync 调 .cmd 要 shell，跨平台最稳的是直接跑 node）。
 */
export function resolveNpmScript(pkg, name, seen = new Set()) {
  if (seen.has(name)) throw new Error(`circular npm script: ${name}`);
  seen.add(name);
  const raw = pkg?.scripts?.[name];
  if (!raw) throw new Error(`missing npm script: ${name}`);
  const chain = [];
  for (const segment of String(raw).split("&&")) {
    const argv = parseScriptArgs(segment.trim());
    if (argv.length === 0) continue;
    if (argv[0] === "npm" && argv[1] === "run") {
      chain.push(...resolveNpmScript(pkg, argv[2], new Set(seen)));
      continue;
    }
    chain.push(argv);
  }
  return chain;
}

/**
 * 堆上限相关的实现在 `scripts/lib/node-env.mjs`（唯一真相，含三层防线的说明）。
 * 这里保留 re-export，是为了不动既有调用点；新代码请直接 import node-env。
 */
import { DEFAULT_HEAP_MB } from "./node-env.mjs";

export { DEFAULT_HEAP_MB, nodeChildEnv, sanitizeNodeOptions } from "./node-env.mjs";

export function stepCommand(step, ctx) {
  // 需要凭据的步骤（真实模型会话）在没配 secret 的环境里跳过，而不是假红。
  if (step.requiresEnv && !ctx.env?.[step.requiresEnv]) {
    return { skip: `没有 ${step.requiresEnv}（CI 未配 secret 时属正常）` };
  }
  // 并发度默认跟随 node（= CPU 数）；PIFORGE_TEST_CONCURRENCY 可压低用于排查 flake。
  // 早先默认压到 4 是为了躲 electron/process-tree 的偶发超时，但那让全量测试从 54s 变成 148s
  // —— 已经在用例里把轮询窗口从 1s 提到 5s 治本，这里不再牺牲速度。
  const concurrency = Number(ctx.testConcurrency) > 0 ? [`--test-concurrency=${Number(ctx.testConcurrency)}`] : [];
  switch (step.kind) {
    case "eslint":
      return { argv: [["node_modules/eslint/bin/eslint.js", "."]], file: ctx.node };
    case "eslint-changed": {
      const files = ctx.changed.filter((file) => existsSyncSafe(ctx.repoRoot, file) && SOURCE_EXT.test(file));
      if (files.length === 0) return { skip: "没有改动的前端/后端源文件" };
      return { argv: [["node_modules/eslint/bin/eslint.js", ...files]], file: ctx.node };
    }
    case "tsc":
      return {
        argv: [[`--max-old-space-size=${ctx.heapMb ?? DEFAULT_HEAP_MB}`, "node_modules/typescript/bin/tsc", "--noEmit"]],
        file: ctx.node,
      };
    case "npm-script": {
      // package.json 里的命令以 `node ...` 开头，argv[0] 必须剥掉：执行器本身就是 node，
      // 否则 `spawnSync(node, ["node", "scripts/x.mjs"])` 会去找名为 "node" 的模块。
      const chain = resolveNpmScript(ctx.pkg, step.script).map((argv) => {
        if (argv[0] !== "node") throw new Error(`npm script ${step.script} 的分段不是 node 命令：${argv.join(" ")}`);
        return argv.slice(1);
      });
      return { argv: chain, file: ctx.node };
    }
    case "test": {
      const [, ...args] = parseScriptArgs(ctx.pkg.scripts.test);
      // node --test 的每个测试文件子进程都继承 NODE_OPTIONS，宿主给的 192MB 会让大测试
      // 直接 heap OOM；这里连执行器一起抬高。
      const heap = `--max-old-space-size=${ctx.heapMb ?? DEFAULT_HEAP_MB}`;
      // 输出被捕获时 node 默认用 tap 报告器：1759 个用例会写出几千行，既慢又难读。spec 只多一行/文件。
      return { argv: [[heap, "--test-reporter=spec", ...concurrency, ...args]], file: ctx.node };
    }
    case "test-changed": {
      const [bin, ...args] = parseScriptArgs(ctx.pkg.scripts.test);
      if (bin !== "node") throw new Error(`unexpected test runner: ${bin}`);
      const flags = args.filter((arg) => arg.startsWith("--"));
      const picked = pickTestsForFiles(ctx.changed, {
        exists: (rel) => existsSyncSafe(ctx.repoRoot, rel),
        listTests: ctx.listTests,
        grepImporters: ctx.grepImporters,
      });
      if (picked.length === 0) return { skip: "改动没有关联 test（要全量请用 --full）" };
      const heap = `--max-old-space-size=${ctx.heapMb ?? DEFAULT_HEAP_MB}`;
      return { argv: [[heap, "--test-reporter=spec", ...concurrency, ...flags, ...picked]], file: ctx.node };
    }
    case "script":
      return { argv: [[step.file]], file: ctx.node };
    default:
      throw new Error(`unknown step kind: ${step.kind}`);
  }
}

function existsSyncSafe(repoRoot, rel) {
  try {
    return fsExists(path.join(repoRoot, rel));
  } catch {
    return false;
  }
}
