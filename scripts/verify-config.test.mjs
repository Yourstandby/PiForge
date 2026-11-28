import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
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
