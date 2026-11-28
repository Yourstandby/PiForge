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

export function shouldRunStep(step, groups) {
  if (step.skipWhenClean && groups.length === 0) return false;
  if (step.groups.includes("*")) return true;
  return step.groups.some((group) => groups.includes(group));
}

const SOURCE_EXT = /\.(ts|tsx|mjs|cjs|js)$/;
const TEST_FILE = /\.test\.(ts|tsx|mjs|cjs|js)$/;

/**
 * 改动文件 → 应该跑哪些测试。只做「同名同目录」，刻意不做 import 图。
 * `exists` 注入是为了纯函数可测（默认 false 时不匹配任何派生 test）。
 */
export function pickTestsForFiles(files, exists = () => false) {
  const picked = new Set();
  for (const file of files) {
    const normalized = String(file).replace(/\\/g, "/");
    if (!SOURCE_EXT.test(normalized)) continue;
    if (TEST_FILE.test(normalized)) {
      picked.add(normalized);
      continue;
    }
    const candidate = normalized.replace(SOURCE_EXT, (_, ext) => `.test.${ext}`);
    if (exists(candidate)) picked.add(candidate);
  }
  return [...picked].sort();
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
      return { argv: [[`--max-old-space-size=${ctx.heapMb ?? DEFAULT_HEAP_MB}`, ...args]], file: ctx.node };
    }
    case "test-changed": {
      const [bin, ...args] = parseScriptArgs(ctx.pkg.scripts.test);
      if (bin !== "node") throw new Error(`unexpected test runner: ${bin}`);
      const flags = args.filter((arg) => arg.startsWith("--"));
      const picked = pickTestsForFiles(ctx.changed, (rel) => existsSyncSafe(ctx.repoRoot, rel));
      if (picked.length === 0) return { skip: "改动没有同名 test（要全量请用 --full）" };
      const heap = `--max-old-space-size=${ctx.heapMb ?? DEFAULT_HEAP_MB}`;
      return { argv: [[heap, ...flags, ...picked]], file: ctx.node };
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
