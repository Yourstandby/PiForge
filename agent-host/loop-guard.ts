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

/** loop-ormica.test.ts 只许追加：已有行不允许被改/删（否则可以悄悄弱化断言）。 */
export function checkAppendOnly(before: string, after: string): { ok: boolean; violations: string[] } {
  const beforeLines = before.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const counts = new Map<string, number>();
  for (const line of after.split(/\r?\n/)) {
    const trimmed = line;
    counts.set(trimmed, (counts.get(trimmed) ?? 0) + 1);
  }
  const violations: string[] = [];
  const need = new Map<string, number>();
  for (const line of beforeLines) need.set(line, (need.get(line) ?? 0) + 1);
  for (const [line, count] of need) {
    const have = after.split(/\r?\n/).filter((item) => item === line).length;
    if (have < count) violations.push("已有测试行被改/删：" + line.trim().slice(0, 80));
  }
  return { ok: violations.length === 0, violations };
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
