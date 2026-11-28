#!/usr/bin/env node
/**
 * Self-check for the "add a settings field" task.
 *   node docs/tasks/add-settings-field/scripts/check.mjs --field <name>
 * Verifies the field is declared, has a default, and is mentioned by a test.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");

function arg(name) {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

const field = arg("field");
const problems = [];
if (!field) problems.push("用法：--field <name>");
else {
  const declaration = readFileSync(path.join(repoRoot, "lib", "desktop-settings.ts"), "utf8");
  if (!declaration.includes(field)) problems.push(`lib/desktop-settings.ts 里找不到 ${field}`);
  const defaultsPath = path.join(repoRoot, "agent-host", "settings-defaults.ts");
  if (!existsSync(defaultsPath)) problems.push("agent-host/settings-defaults.ts 不存在");
  else if (!readFileSync(defaultsPath, "utf8").includes(field)) {
    problems.push(`agent-host/settings-defaults.ts 里没有默认值 ${field}`);
  }
  const tests = readFileSync(path.join(repoRoot, "lib", "desktop-settings.test.ts"), "utf8");
  if (!tests.includes(field)) problems.push(`lib/desktop-settings.test.ts 没有覆盖 ${field}`);
}

if (problems.length > 0) {
  for (const problem of problems) console.error(`✗ ${problem}`);
  process.exit(1);
}
console.log(`✓ ${field} 已声明、有默认值、有测试`);
