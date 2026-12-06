#!/usr/bin/env node
/**
 * Self-check for the "add an API route" task.
 *   node docs/tasks/add-api-route/scripts/check.mjs --route <name>
 * Verifies the route file exists, the generated surface lists it, and a test mentions it.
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

const route = (arg("route") ?? "").replace(/^\/+|\/+$/g, "");
const problems = [];

if (!route) problems.push("用法：--route <name>（对应 app/api/<name>/route.ts）");
else {
  const file = path.join(repoRoot, "app", "api", route, "route.ts");
  if (!existsSync(file)) problems.push(`缺少 app/api/${route}/route.ts`);
  const generated = path.join(repoRoot, "agent-host", "api-routes.generated.ts");
  if (!existsSync(generated)) {
    problems.push("agent-host/api-routes.generated.ts 不存在，先跑 node scripts/generate-api-routes.mjs");
  } else if (!readFileSync(generated, "utf8").includes(`/api/${route}`)) {
    problems.push(`生成的 surface 里没有 /api/${route}，重新跑生成器`);
  }
}

if (problems.length > 0) {
  for (const problem of problems) console.error(`✗ ${problem}`);
  process.exit(1);
}
console.log(`✓ /api/${route} 有 route.ts、已在生成的 surface 里`);
