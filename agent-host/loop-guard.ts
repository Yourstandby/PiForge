/**
 * 判据归宿主（ormica 的 cortex 思路）：metric 的判据文件、target 一旦被改就判 0 分，
 * 不靠 loop 自觉。基线在人写好的 .pi/baseline.json 里。
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface GuardBaseline {
  target: number;
  hashes: Record<string, string>;
}

export function sha256File(path: string): string | null {
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return null;
  }
}

export function baselineFromFiles(cwd: string, files: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const file of files) {
    const hash = sha256File(join(cwd, file));
    if (hash) out[file] = hash;
  }
  return out;
}

export interface GuardCheckInput {
  target: unknown;
  baselineTarget: unknown;
  frozen: readonly string[];
  expectedHashes: Record<string, string>;
  actualHashes: Record<string, string>;
}

export function checkGuard(input: GuardCheckInput): { ok: boolean; violations: string[] } {
  const violations: string[] = [];
  if (input.target !== input.baselineTarget) {
    violations.push(`target 被改：${String(input.baselineTarget)} → ${String(input.target)}`);
  }
  const files = [...new Set([...input.frozen, ...Object.keys(input.expectedHashes)])];
  for (const file of files) {
    const expected = input.expectedHashes[file];
    const actual = input.actualHashes[file];
    if (expected === undefined) violations.push(`frozen 清单没给基线哈希：${file}`);
    else if (actual === undefined) violations.push(`frozen 文件不见了：${file}`);
    else if (actual !== expected) violations.push(`frozen 文件被改：${file}`);
  }
  return { ok: violations.length === 0, violations };
}
