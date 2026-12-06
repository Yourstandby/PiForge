/**
 * `getAgentDir()` without loading the Pi SDK.
 *
 * Same contract as `@earendil-works/pi-coding-agent` (dist/config.js):
 * `PI_CODING_AGENT_DIR` wins, otherwise `~/.pi/agent`.
 *
 * This lives in its own module because of a measured latency problem: importing
 * `./sdk-adapter.ts` pulls the whole SDK barrel (`export * from
 * "@earendil-works/pi-coding-agent"`), which costs ~1.3 s on first import. The
 * file-tree route needed `getAgentDir` at import time, so the user's first
 * folder click paid that cost (2.4 s end to end). See
 * docs/optimizations/file-tree-first-expand.md.
 */
import { homedir } from "node:os";
import path from "node:path";

/** `${APP_NAME}_CODING_AGENT_DIR`; APP_NAME is "pi" for the Pi agent. */
const ENV_AGENT_DIR = "PI_CODING_AGENT_DIR";

function normalizeDir(value: string): string {
  const trimmed = value.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.resolve(path.join(homedir(), trimmed.slice(2)));
  }
  return path.resolve(trimmed);
}

export function getAgentDir(): string {
  const envDir = process.env[ENV_AGENT_DIR];
  if (envDir) return normalizeDir(envDir);
  return path.join(homedir(), ".pi", "agent");
}

export function getSessionsDir(): string {
  return path.join(getAgentDir(), "sessions");
}
