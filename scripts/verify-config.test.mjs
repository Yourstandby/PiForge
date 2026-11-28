import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { PROFILES, resolveProfile } from "./lib/verify-steps.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(path.join(repoRoot, rel), "utf8");
const pkg = JSON.parse(read("package.json"));

test("verify 档位与脚本一一对应，ci-full 覆盖 token 护栏", () => {
  for (const name of ["changed", "fast", "full", "precommit", "ci", "ci-full", "prod"]) {
    assert.ok(PROFILES[name], `缺少档位 ${name}`);
  }
  const ids = resolveProfile("ci-full").map((step) => step.id);
  for (const id of ["agent-host", "bundle-agent-host", "smoke-extension-ui-bundled", "smoke-prefix-budget", "measure-increment", "measure-long-session"]) {
    assert.ok(ids.includes(id), `ci-full 必须包含 ${id}`);
  }
  assert.match(pkg.scripts.verify, /node scripts\/verify\.mjs$/);
  assert.match(pkg.scripts["verify:ci"], /--ci$/);
  assert.match(pkg.scripts["verify:ci-full"], /--ci-full$/);
  assert.match(pkg.scripts["setup:hooks"], /install-hooks\.mjs$/);
  // 闸门档位必须含 agent-host 构建与冒烟：干净工作区也要真跑，不能靠 groups 门控跳过。
  for (const gate of ["full", "ci", "ci-full", "prod"]) {
    const gateSteps = resolveProfile(gate).map((step) => step.id);
    assert.ok(!gateSteps.includes("agent-host-if-dirty"), `${gate} 不该用按需构建`);
  }
  assert.ok(resolveProfile("full").some((step) => step.id === "agent-host"));
  // 会真起子进程的用例必须串行跑，各闸门档位都要包含这一步。
  for (const gate of ["full", "ci", "ci-full", "prod"]) {
    assert.ok(resolveProfile(gate).some((step) => step.id === "test-processes"), `${gate} 缺少串行进程用例步骤`);
  }
  assert.ok(resolveProfile("full").some((step) => step.id === "smoke-agent-host"));
});

test("CI 里只允许一处 lint/tsc/test：其它都要走 verify", () => {
  const ci = read(".github/workflows/ci.yml");
  assert.match(ci, /node scripts\/verify\.mjs --ci$/m, "缺少 verify --ci 步骤");
  assert.match(ci, /node scripts\/verify\.mjs --ci-full$/m, "缺少 verify --ci-full 步骤");
  const offenders = [
    [/run: npm run lint$/m, "手写的 npm run lint"],
    [/run: npx tsc --noEmit$/m, "手写的 npx tsc --noEmit"],
    [/run: npm test$/m, "手写的 npm test"],
    [/run: npm run smoke:prefix-budget$/m, "手写的 smoke:prefix-budget"],
    [/run: npm run measure:increment$/m, "手写的 measure:increment"],
  ];
  for (const [pattern, label] of offenders) {
    assert.equal(pattern.test(ci), false, `ci.yml 里不该再有${label}（改 scripts/lib/verify-steps.mjs）`);
  }
});

test("pre-commit 钩子存在且跑 verify --precommit", () => {
  const hook = read(".githooks/pre-commit");
  assert.match(hook, /verify\.mjs --precommit/);
  assert.ok(existsSync(path.join(repoRoot, "scripts", "install-hooks.mjs")));
});

/**
 * AGENTS.md 会被注入系统提示（measure-prefix 用 cwd=repoRoot 的 DefaultResourceLoader 加载它），
 * 所以它的体积直接进 token 预算：每 1KB 中文约 +175 tok。
 * 这条守卫的作用是让「往里塞细节」在提交时就被拦住，而不是三个月后发现 prefix 又超了。
 */
const AGENTS_MAX_BYTES = 11 * 1024;

test("AGENTS.md 体积有上限（它进系统提示，直接吃 token 预算）", () => {
  const bytes = statSync(path.join(repoRoot, "AGENTS.md")).size;
  assert.ok(
    bytes <= AGENTS_MAX_BYTES,
    `AGENTS.md ${bytes}B > 上限 ${AGENTS_MAX_BYTES}B：细节请放 docs/parallel-agents.md 或 CONTRIBUTING.md，` +
      "本文件只留指针（它会被注入系统提示，每 1KB 中文约 +175 tok）",
  );
});

test("AGENTS.md 指向的详细文档真实存在", () => {
  const agents = read("AGENTS.md");
  assert.match(agents, /docs\/parallel-agents\.md/);
  const detail = read("docs/parallel-agents.md");
  assert.ok(detail.length > 1500, "docs/parallel-agents.md 太短，细节像是丢了");
});
