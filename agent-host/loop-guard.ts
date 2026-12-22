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

/** 把测试源码按顶层 test( 开头切成块（本仓库测试文件每条 test 顶格）。 */
export function testBlocks(source: string): Array<{ name: string; text: string }> {
  return source
    .split(/\r?\n(?=test\()/)
    .filter((chunk) => chunk.startsWith("test(") || chunk.includes("\ntest("))
    .map((chunk) => chunk.slice(chunk.indexOf("test(")))
    .filter((chunk) => chunk.startsWith("test("))
    .map((chunk) => ({ name: /^test\(\s*"([^"]+)"/.exec(chunk)?.[1] ?? "(未命名)", text: chunk.replace(/\r\n/g, "\n").trim() }));
}

/** 从测试文件 import 里提炼被测模块的导出符号名（排除 .test.ts 自身）。 */
export function importedSymbolsFromTest(source: string): string[] {
  const symbols = new Set<string>();
  const re = /import\s*\{([^}]+)\}\s*from\s*"\.{1,2}\/([^"]+)\.ts"/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(source)) !== null) {
    const moduleName = match[2];
    if (moduleName.endsWith(".test")) continue;
    for (const raw of match[1].split(",")) {
      const name = raw.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0]?.trim();
      if (name) symbols.add(name);
    }
  }
  return [...symbols];
}

const ASSERT_RE = /assert\.(?:ok|equal|notEqual|strictEqual|deepEqual|deepStrictEqual|match|doesNotMatch|throws|rejects|fail)\s*\(/g;
const TRIVIAL_RE = /assert\.ok\(\s*true\s*[,)]|assert\.(?:equal|notEqual|strictEqual)\(\s*([A-Za-z0-9_"'.-]+)\s*,\s*\1\s*[,)]|assert\.(?:deepEqual|deepStrictEqual)\(\s*(\{\}|\[\])\s*,\s*\2\s*[,)]/g;

function substantive(text: string, symbols: readonly string[]): string | null {
  const asserts = text.match(ASSERT_RE)?.length ?? 0;
  const trivial = text.match(TRIVIAL_RE)?.length ?? 0;
  if (asserts === 0) return "没有断言";
  if (asserts <= trivial) return "只有恒真断言";
  const hasComparison = /assert\.(?:equal|notEqual|strictEqual|deepEqual|deepStrictEqual|match|doesNotMatch|throws|rejects)\s*\(/.test(text);
  if (!hasComparison) return "只有真值断言";
  if (symbols.length > 0 && !symbols.some((sym) => new RegExp("\\b" + sym.replace(/[.*+?^\${}()|[\]\\]/g, "\\$&") + "\\b").test(text))) {
    return "没有引用被测实现的符号";
  }
  return null;
}

/** 只查新增的 test 块（已有块受 append-only 保护，不改旧账）。 */
export function checkNewTestSubstance(
  before: string,
  after: string,
  symbols: readonly string[],
): { ok: boolean; violations: string[] } {
  const oldTexts = new Set(testBlocks(before).map((block) => block.text));
  const violations: string[] = [];
  for (const block of testBlocks(after)) {
    if (oldTexts.has(block.text)) continue;
    const problem = substantive(block.text, symbols);
    if (problem) violations.push(`无价值新测试（${problem}）：${block.name}`);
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
