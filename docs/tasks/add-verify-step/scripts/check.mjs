#!/usr/bin/env node
/**
 * Self-check for the "add a verify step" task.
 *   node docs/tasks/add-verify-step/scripts/check.mjs --id <step-id> [--profile <name>]
 * Exits 0 only when the step is defined, referenced by the profile, and covered by a test.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { PROFILES, STEPS, resolveProfile } from "../../../../scripts/lib/verify-steps.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");

function arg(name) {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

const id = arg("id");
const profile = arg("profile") ?? "full";
const problems = [];

if (!id) problems.push("用法：--id <step-id> [--profile <name>]");
else if (!STEPS[id]) problems.push(`STEPS 里没有 ${id}`);
else if (!PROFILES[profile]) problems.push(`PROFILES 里没有 ${profile}`);
else if (!resolveProfile(profile).some((step) => step.id === id)) {
  problems.push(`${profile} 没有引用 ${id}（档位：${Object.keys(PROFILES).join(
)}）`);
}

if (id && !problems.length) {
  const tests = readFileSync(path.join(repoRoot, "scripts/verify.test.mjs"), "utf8");
  if (!tests.includes(id) && !tests.includes(STEPS[id].kind)) {
    problems.push(`scripts/verify.test.mjs 没有覆盖 ${id} 或其 kind (${STEPS[id].kind})`);
  }
}

if (problems.length > 0) {
  for (const problem of problems) console.error(`✗ ${problem}`);
  process.exit(1);
}
console.log(`✓ ${id} 已定义、在 ${profile} 档位里、且有测试覆盖`);
