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
  const reads = toolCalls.filter((call) => call.status === "ok" && READ_ONLY_TOOLS.has(call.name));
  if (reads.length === 0) return null;
  const cited = output.split(/\r?\n/).find((line) => !NEGATION_RE.test(line) && FILE_REF_RE.test(line));
  if (!cited) return null;
  pushUnique(evidence, `inspected: ${bounded(cited)}`);
  return {
    verified: true,
    tone: "passed",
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

/**
 * 「读过东西」的工具名。
 *
 * 只认 read/grep/find/ls 是错的：本机工具名还包括 search_text / list_files /
 * repo_stats 这些 MCP 条目，名字对不上时「只读核对」这条兜底永远不触发 ——
 * 一次真的读过代码的调查也会被判成「报告只有文本自述」。
 */
const READ_ONLY_TOOLS = new Set([
  "read",
  "read_file",
  "cat",
  "head",
  "tail",
  "grep",
  "rg",
  "find",
  "ls",
  "glob",
  "tree",
  "search_text",
  "list_files",
  "repo_stats",
  "session_search",
]);

/** 「跑过东西」的工具名：它们不算只读，但 exit 0 的测试命令就是执行证据。 */
const EXEC_TOOLS = new Set(["bash", "powershell", "shell", "exec", "run_command"]);

/**
 * 有没有**执行类**证据：成功的只读调用，或一条成功的测试/构建命令。
 *
 * 原来的实现只认只读调用，于是「只有 bash 跑测试、没 read 过文件」的 Agent
 * 明明贴了通过结果，仍被判成未验证 —— 证据在，判定方看不见。
 */
function hasExecutionEvidence(toolCalls: SubagentVerificationInput["toolCalls"]): boolean {
  return toolCalls.some((call) => {
    if (call.status !== "ok") return false;
    if (READ_ONLY_TOOLS.has(call.name)) return true;
    return EXEC_TOOLS.has(call.name) && TEST_COMMAND_RE.test(call.detail ?? "");
  });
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
    /* 「0 failing」是 vitest/mocha 的通过读数，不能算失败证据。 */
    if (FAILURE_RE.test(line) && !/0 (?:failed|failing|failures?|errors?)/i.test(line)) {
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
      tone: "failed",
      checkedAt: now,
      reason: `完成报告包含 ${failure} 条测试/构建失败证据`,
      evidence,
      required: true,
    };
  }
  if (success > 0) {
    if (!hasExecutionEvidence(input.toolCalls)) {
      return {
        verified: false,
        tone: "unproven",
        checkedAt: now,
        reason: "报告只有文本自述，没有实际工具调用证据",
        evidence,
        required: true,
      };
    }
    return {
      verified: true,
      tone: "passed",
      checkedAt: now,
      reason: `找到 ${success} 条测试/构建通过证据，且有实际工具调用`,
      evidence,
      required: true,
    };
  }
  if (weak > 0) {
    return {
      verified: false,
      tone: "unproven",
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
    tone: "unproven",
    checkedAt: now,
    reason: "未找到测试执行证据",
    evidence: evidence.length > 0 ? evidence : ["no verification evidence in the final report"],
    /* 没有任何测试迹象 = 这类产出本来就没有可跑的东西。gate 不该拿它当阻塞证据。 */
    required: false,
  };
}
