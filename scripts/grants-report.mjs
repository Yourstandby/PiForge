#!/usr/bin/env node
/**
 * 打印一个 session bundle 里的授权账本：
 *   node scripts/grants-report.mjs <bundle.pi-bundle> [--diff <other-bundle>]
 *
 * 这是「账本可视化」的最小可用形态：UI 面板还没接，但结论已经可查、可 diff、可进 PR 描述。
 */
import { readFileSync } from "node:fs";
import process from "node:process";
import { diffGrants, summarizeGrants } from "../agent-host/authorization-ledger.ts";
import { bundleSummary, parseBundle } from "../lib/session-bundle.ts";

function toGrants(manifest) {
  const grants = manifest.grants ?? {};
  const list = (value) => (Array.isArray(value) ? value : []);
  return {
    network: grants.network === true,
    allowPrivate: grants.allowPrivate === true,
    paths: list(grants.paths),
    hosts: list(grants.hosts),
    cidrs: list(grants.cidrs),
    credentials: list(grants.credentials),
    desktop: list(grants.desktop),
  };
}

const args = process.argv.slice(2);
const targets = args.filter((arg) => !arg.startsWith("--") && arg !== args[args.indexOf("--diff") + 1]);
const diffIndex = args.indexOf("--diff");
const diffTarget = diffIndex === -1 ? undefined : args[diffIndex + 1];

if (targets.length === 0) {
  console.error("用法：node scripts/grants-report.mjs <bundle> [--diff <other-bundle>]");
  process.exit(1);
}

const bundle = parseBundle(readFileSync(targets[0], "utf8"));
console.log(`== ${targets[0]} ==`);
for (const line of bundleSummary(bundle.manifest)) console.log(`  ${line}`);
console.log("-- grants --");
for (const line of summarizeGrants(toGrants(bundle.manifest))) console.log(`  ${line}`);

if (diffTarget) {
  const other = parseBundle(readFileSync(diffTarget, "utf8"));
  const { added, removed } = diffGrants(toGrants(bundle.manifest), toGrants(other.manifest));
  console.log(`-- diff vs ${diffTarget} --`);
  for (const item of added) console.log(`  + ${item}`);
  for (const item of removed) console.log(`  - ${item}`);
  if (added.length === 0 && removed.length === 0) console.log("  (no change)");
}
