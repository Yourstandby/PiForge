/**
 * Sub-agent verification guardrail (v0.5.0 stage 8 step 4).
 *
 * Children are read-only, so the Host cannot re-run their tests. Instead it
 * inspects the final report (and the tools they called) for concrete execution
 * evidence: a test/build/lint/typecheck result with a pass/fail outcome.
 * No evidence => `verified: false`, which is surfaced in the UI but does NOT
 * block the parent by default.
 */
import type {
  SubagentToolCallView,
  SubagentVerification,
} from "../contract/domains/subagents.ts";

const MAX_EVIDENCE = 5;
const MAX_EVIDENCE_LINE = 240;
const MAX_OUTPUT_SCAN = 20_000;

/** "tests passed", "12 passing", "tsc --noEmit: 0 errors", "build succeeded". */
const SUCCESS_RE =
  /\b(?:tests?|specs?|suites?|vitest|jest|pytest|tsc|typecheck|type-check|lint|eslint|build|compile)\b[^\n]{0,120}?\b(?:pass(?:ed|es|ing)?|ok|success(?:ful(?:ly)?)?|green|0 (?:failed|failures?|errors?)|no (?:failures?|errors?)|clean)\b/i;

/** "3 tests failed", "1 failing", "build failed". */
const FAILURE_RE =
  /\b(?:tests?|specs?|suites?|vitest|jest|pytest|tsc|typecheck|type-check|lint|eslint|build|compile)\b[^\n]{0,120}?\b(?:fail(?:ed|ing|ures?)?|errors?|broken)\b/i;

const NEGATION_RE =
  /\b(?:not|didn'?t|did not|unable to|cannot|can'?t|couldn'?t)\b[^\n]{0,40}\b(?:run|execute|verify|test)\b|未(?:运行|执行)|无法(?:运行|执行)|没有(?:运行|执行)/i;

/** Commands that would produce verification evidence if they had run. */
const TEST_COMMAND_RE =
  /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|tests|vitest|jest|tsc|lint|typecheck|build)\b|\b(?:tsc|eslint|vitest|jest|pytest|go test|cargo test|dotnet test)\b/i;

/**
 * 只读 Agent 跑不了测试，它的"执行证据"只能是读到的东西。
 *
 * gate 的条件是「全部子 Agent 通过校验」，而 review/investigate 这类派活的产出
 * 天然没有测试结果 —— 按测试证据判定的话它们永远 verified:false，gate 就永久红着，
 * 人看到的是"卡在全部子 Agent 通过校验"，却没有任何一步能做。
 * 所以：确实调用了只读工具、且报告里指到具体文件行号的，算作「已核对」，
 * 理由写清楚是只读核对，不谎称跑过测试。
 */
const FILE_REF_RE = /(?:[\w.@-]+\/)*[\w.@-]+\.[cm]?[jt]sx?\b(?::\d+(?:-\d+)?)?/;

function readOnlyChecked(
  output: string,
  toolCalls: SubagentVerificationInput["toolCalls"],
  evidence: string[],
  now: number,
): SubagentVerification | null {
  const reads = toolCalls.filter((call) => call.status === "ok" && EVIDENCE_TOOLS.has(call.name));
  if (reads.length === 0) return null;
  const cited = output.split(/\r?\n/).find((line) => !NEGATION_RE.test(line) && FILE_REF_RE.test(line));
  if (!cited) return null;
  pushUnique(evidence, `inspected: ${bounded(cited)}`);
  return {
    verified: true,
    checkedAt: now,
    reason: `只读核对：${reads.length} 次成功的读取调用，报告指到了具体文件（无测试证据可跑）`,
    evidence,
  };
}

const TEST_PATH_RE =
  /(?:^|[\s"'`(])(?:[\w.@-]+\/)*(?:__tests__|tests?|specs?)\/[\w./-]+|[\w./-]+\.(?:test|spec)\.[cm]?[jt]sx?/i;

function bounded(line: string): string {
  const clean = line.replace(/\s+/g, " ").trim();
  return clean.length > MAX_EVIDENCE_LINE ? `${clean.slice(0, MAX_EVIDENCE_LINE - 1)}…` : clean;
}

function pushUnique(target: string[], value: string): void {
  if (target.length >= MAX_EVIDENCE) return;
  if (!target.includes(value)) target.push(value);
}

export interface SubagentVerificationInput {
  output: string;
  toolCalls: Array<Pick<SubagentToolCallView, "name" | "detail" | "status">>;
}

const EVIDENCE_TOOLS = new Set(["read", "grep", "find", "ls"]);

function hasSuccessfulReadOnlyCall(toolCalls: SubagentVerificationInput["toolCalls"]): boolean {
  return toolCalls.some((call) => call.status === "ok" && EVIDENCE_TOOLS.has(call.name));
}

export function checkSubagentVerification(
  input: SubagentVerificationInput,
  now: number = Date.now(),
): SubagentVerification {
  const output = (input.output ?? "").slice(-MAX_OUTPUT_SCAN);
  const evidence: string[] = [];
  let success = 0;
  let failure = 0;
  let weak = 0;

  for (const rawLine of output.split(/\r?\n/)) {
    const line = bounded(rawLine);
    if (!line || NEGATION_RE.test(line)) continue;
    if (TEST_PATH_RE.test(line)) {
      weak += 1;
      pushUnique(evidence, `test reference: ${line}`);
      continue;
    }
    if (FAILURE_RE.test(line) && !/0 (?:failed|failures?|errors?)/i.test(line)) {
      failure += 1;
      pushUnique(evidence, `failure: ${line}`);
      continue;
    }
    if (SUCCESS_RE.test(line)) {
      success += 1;
      pushUnique(evidence, `result: ${line}`);
    }
  }

  for (const call of input.toolCalls) {
    const detail = (call.detail ?? "").trim();
    if (!detail) continue;
    if (call.name === "bash" || call.name === "powershell") {
      if (TEST_COMMAND_RE.test(detail)) {
        weak += 1;
        pushUnique(evidence, `command: ${bounded(detail)}`);
      }
    } else if (TEST_PATH_RE.test(detail)) {
      weak += 1;
      pushUnique(evidence, `inspected: ${bounded(detail)}`);
    }
  }

  /* 有没有「该被校验」的迹象：出现测试/构建/类型检查的**结果**（通过或失败）。
     它决定 required，而不决定 verified —— 两者是不同的问题：
     「该测的有没有测过」vs「测没测对」。
     只引用了测试文件、或只跑了 `npm test` 却没有任何结果（weak）不算：那是「没验过」，
     不是「验了没过」。把它当阻塞证据，gate 就永久红在一条没人能执行的条件上 ——
     归档的子 Agent 没有任何接口能删，红一次就再也消不掉。 */
  const required = success > 0 || failure > 0;
  if (failure > 0) {
    return {
      verified: false,
      checkedAt: now,
      reason: `完成报告包含 ${failure} 条测试/构建失败证据`,
      evidence,
      required: true,
    };
  }
  if (success > 0) {
    if (!hasSuccessfulReadOnlyCall(input.toolCalls)) {
      return {
        verified: false,
        checkedAt: now,
        reason: "报告只有文本自述，没有实际工具调用证据",
        evidence,
        required: true,
      };
    }
    return {
      verified: true,
      checkedAt: now,
      reason: `找到 ${success} 条测试/构建通过证据，且有实际只读工具调用`,
      evidence,
      required: true,
    };
  }
  if (weak > 0) {
    return {
      verified: false,
      checkedAt: now,
      reason: "只引用了测试文件或命令，但没有执行结果（无校验义务，不阻塞）",
      evidence,
      required: false,
    };
  }
  // 最后一道：没有任何测试/构建字样时，退回「只读核对」判定，不让 review 类派活卡死 gate。
  const readOnly = readOnlyChecked(output, input.toolCalls, evidence, now);
  if (readOnly) return readOnly;
  return {
    verified: false,
    checkedAt: now,
    reason: "未找到测试执行证据",
    evidence: evidence.length > 0 ? evidence : ["no verification evidence in the final report"],
    /* 没有任何测试迹象 = 这类产出本来就没有可跑的东西。gate 不该拿它当阻塞证据。 */
    required: false,
  };
}
