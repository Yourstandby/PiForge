#!/usr/bin/env node
/**
 * agent-host 构建包装：generate-api-routes → tsc → bundle。
 *
 * 为什么要有 wrapper：`tsc` 的 `outDir` / `tsBuildInfoFile` 只能靠命令行覆盖，
 * 而并行会话需要各自独立的 `agent-host/dist-<tag>`（见 `scripts/lib/build-dirs.mjs`）。
 * 默认（未设 `PIFORGE_BUILD_TAG`）与原来那条 `package.json` 命令完全等价。
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { buildDirs } from "./lib/build-dirs.mjs";
import { ensureHeapFloor, heapMbFromEnv, nodeChildEnv } from "./lib/node-env.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dirs = buildDirs(repoRoot);
const heapMb = Number(process.env.PIFORGE_BUILD_HEAP_MB ?? heapMbFromEnv(process.env));
const floor = ensureHeapFloor({ floorMb: heapMb });
if (floor.restarted) process.exit(floor.status ?? 1);
const env = nodeChildEnv(process.env, { heapMb });
const relDist = path.relative(repoRoot, dirs.agentHostDist).split(path.sep).join("/");

const steps = [
  ["generate-api-routes", [path.join(repoRoot, "scripts", "generate-api-routes.mjs")]],
  [
    "tsc",
    [
      `--max-old-space-size=${heapMb}`,
      path.join(repoRoot, "node_modules", "typescript", "bin", "tsc"),
      "-p",
      "agent-host/tsconfig.json",
      "--outDir",
      relDist,
      "--tsBuildInfoFile",
      `${relDist}/.tsbuildinfo`,
    ],
  ],
  ["bundle", [path.join(repoRoot, "scripts", "bundle-agent-host.mjs")]],
];

for (const [label, args] of steps) {
  const result = spawnSync(process.execPath, args, { cwd: repoRoot, env, stdio: "inherit" });
  if (result.status !== 0) {
    console.error(`build-agent-host: ${label} failed (exit ${result.status ?? 1})`);
    process.exit(result.status ?? 1);
  }
}

if (dirs.tag) {
  console.log(`build-agent-host: 产物隔离到 agent-host/dist-${dirs.tag}`);
}
