/**
 * verify 执行器 —— 机器签发 `done` 的唯一来源。
 *
 * 三条不能妥协的性质：
 *   1. **判据先过白名单**（verify-policy）。写不出合规判据的任务根本跑不到这里。
 *   2. **指纹机器生成**。用 LLM 摘要失败原因的话，两次相同的失败会得到两段不同的
 *      文字，"相同失败 -> blocked" 那条刹车永远触发不了，任务会在同一个坑里磨到
 *      attempt 用尽再被一刀砍死，白烧 N 倍 token。
 *   3. **fail-fast**。第一条命令红就停，不跑后面的 —— 否则失败输出里混进前后无关的
 *      噪声，指纹不稳定。
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  markVerified,
  recordFailure,
  type FailureOutcome,
  type ProjectPlan,
} from "./project-plan.ts";
import { classifyVerifyCommand, type VerifyScope } from "./verify-policy.ts";

/** 单条命令默认超时。verify 可以慢，但不能永远不返回。 */
export const DEFAULT_VERIFY_TIMEOUT_MS = 300_000;

/** 每个流最多留这么多字节（只留尾部，够判指纹和给人看）。 */
export const MAX_STREAM_BYTES = 256 * 1024;

/** 指纹只用规范化的尾部这么多行。 */
export const FINGERPRINT_TAIL_LINES = 40;

export interface CommandRunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface CommandOutcome extends CommandRunResult {
  command: string;
  argv: string[];
}

export interface VerifyRunResult {
  ok: boolean;
  /** 逐条结果（fail-fast，所以通常只有一条失败就停了）。 */
  outcomes: CommandOutcome[];
  /** 机器生成的失败指纹；全绿时为空串。 */
  fingerprint: string;
  /** 白名单拒绝：这是契约问题，不该消耗 attempt。 */
  rejected: { command: string; code: string; reason: string } | null;
}

export type CommandRunner = (
  argv: string[],
  cwd: string,
  timeoutMs: number,
) => Promise<CommandRunResult>;

/**
 * Windows 的 npm / npx 是 .cmd 垫片，必须经 cmd.exe。参数含空格的加引号——
 * 路径里有空格是很常见的，不引会静默切成两个参数。
 */
export function defaultRunCommand(argv: string[], cwd: string, timeoutMs: number): Promise<CommandRunResult> {
  return new Promise((resolve) => {
    const [command, ...args] = argv;
    if (!command) {
      resolve({ exitCode: null, stdout: "", stderr: "空命令", timedOut: false });
      return;
    }

    let child;
    if (process.platform === "win32") {
      const comspec = process.env.ComSpec || "cmd.exe";
      const line = [command, ...args].map((item) => (/\s/.test(item) ? `"${item}"` : item)).join(" ");
      child = spawn(comspec, ["/d", "/s", "/c", line], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } else {
      child = spawn(command, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    }

    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result: CommandRunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // 已经退出就没什么可杀的
      }
      finish({ exitCode: null, stdout, stderr: `\n[verify] 超时 ${timeoutMs}ms，已强杀`, timedOut: true });
    }, timeoutMs);

    const append = (current: string, chunk: string) => {
      const next = current + chunk;
      return next.length > MAX_STREAM_BYTES ? next.slice(-MAX_STREAM_BYTES) : next;
    };

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout = append(stdout, chunk);
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr = append(stderr, chunk);
    });
    child.on("error", (error) => {
      finish({ exitCode: null, stdout, stderr: `${stderr}\n[verify] 起不来：${String(error)}`, timedOut: false });
    });
    child.on("close", (code) => {
      finish({ exitCode: code, stdout, stderr, timedOut: false });
    });
  });
}

export function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "");
}

/**
 * 把一次失败的输出规范成**稳定**的形状。
 *
 * 三件必须抹掉的东西，否则同一个错误每次都会算出不同指纹：
 *   - 耗时（`(0.83ms)`）—— 每次都不一样；
 *   - 绝对路径前缀 —— 工作树在不同机器 / 不同 attempt 下路径不同；
 *   - 行号列号 —— 代码挪一行，同一个断言还是同一个失败。
 * 抹成 `:L:C` 保留"有位置"这个事实，丢掉"在第几行"这个噪声。
 */
export function normalizeOutput(text: string): string {
  let out = stripAnsi(text).replace(/\r\n?/g, "\n");
  out = out.replace(/\((?:\d+(?:\.\d+)?)\s*(?:ms|s|m)\b[^)]*\)/g, "");
  out = out.replace(/\b\d+(?:\.\d+)?\s*(?:ms|seconds?|s)\b/g, "");
  // 路径 -> basename
  out = out.replace(/(?:\bfile:\/\/\/)?(?:[A-Za-z]:)?[\\/](?:[^\s:()"'<>]*[\\/])*([^\s:()"'<>\\/]+)/g, "$1");
  // 行:列 -> L:C
  out = out.replace(/:(\d+):(\d+)\b/g, ":L:C");
  out = out.replace(/:(\d+)\b(?=\s)/g, ":L");
  return out
    .split("\n")
    .map((line) => line.replace(/\s+$/g, ""))
    .filter((line) => line.trim().length > 0)
    .join("\n");
}

/** 抓失败用例名。node:test 的 spec reporter 用 ✖，TAP 用 "not ok N - name"。 */
export function extractFailingTests(text: string): string[] {
  const plain = stripAnsi(text);
  const found = new Set<string>();
  for (const line of plain.split("\n")) {
    const spec = /^\s*[✖✗]\s+(.+)$/.exec(line);
    if (spec?.[1]) {
      found.add(spec[1].replace(/\s*\([^)]*\)\s*$/, "").trim());
      continue;
    }
    const tap = /^\s*not ok\s+\d+\s*-\s*(.+)$/i.exec(line);
    if (tap?.[1]) found.add(tap[1].trim());
  }
  return [...found].filter(Boolean).sort();
}

function tail(text: string, lines: number): string {
  const all = text.split("\n");
  return all.slice(Math.max(0, all.length - lines)).join("\n");
}

/**
 * 由失败结果算指纹 —— 纯机器，禁 LLM 参与。
 *
 * 组成：排序后的失败用例名 + 规范化输出尾部。
 * 用例名优先，因为它最稳：断言改了、消息改了，失败的还是那个用例。
 */
export function fingerprintFailures(outcomes: readonly CommandOutcome[]): string {
  const failed = outcomes.filter((outcome) => (outcome.exitCode ?? 1) !== 0 || outcome.timedOut);
  if (failed.length === 0) return "";

  const parts: string[] = [];
  for (const outcome of failed) {
    const combined = normalizeOutput(`${outcome.stdout}\n${outcome.stderr}`);
    const tests = extractFailingTests(combined);
    parts.push(`cmd:${outcome.argv.slice(0, 2).join(" ")}`);
    if (tests.length > 0) parts.push(`tests:${tests.join("|")}`);
    parts.push(tail(combined, FINGERPRINT_TAIL_LINES));
  }

  return createHash("sha256").update(parts.join("\n---\n")).digest("hex").slice(0, 16);
}

export interface RunVerifyOptions {
  cwd: string;
  scope?: VerifyScope;
  timeoutMs?: number;
  run?: CommandRunner;
}

/**
 * 按顺序跑 verify，第一条红就停。
 *
 * 白名单拒绝 → 直接返回 `rejected`，**不消耗 attempt**：命令本身不合法时重派一百次
 * 也一样会被拒，那是契约要改，不是 agent 要再努力。
 */
export async function runVerify(
  commands: readonly string[],
  options: RunVerifyOptions,
): Promise<VerifyRunResult> {
  const run = options.run ?? defaultRunCommand;
  const timeoutMs = options.timeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS;
  const scope = options.scope ?? "task";
  const outcomes: CommandOutcome[] = [];

  for (const command of commands) {
    const verdict = classifyVerifyCommand(command, scope);
    if (!verdict.allowed || !verdict.argv) {
      return {
        ok: false,
        outcomes,
        fingerprint: "",
        rejected: { command, code: verdict.code ?? "E_NOT_WHITELISTED", reason: verdict.reason ?? "" },
      };
    }

    const result = await run(verdict.argv, options.cwd, timeoutMs);
    const outcome: CommandOutcome = { command, argv: verdict.argv, ...result };
    outcomes.push(outcome);

    const ok = !result.timedOut && result.exitCode === 0;
    if (!ok) {
      return { ok: false, outcomes, fingerprint: fingerprintFailures(outcomes), rejected: null };
    }
  }

  return { ok: true, outcomes, fingerprint: "", rejected: null };
}

/**
 * 把 verify 结果落到计划上 —— `done` 唯一的签发点。
 *
 * 三条分支的处理完全不同，混在一起会毁掉刹车：
 *   - 全绿 → `verified`（不看 LLM 怎么说）
 *   - 白名单拒绝 → 直接 `blocked`（契约问题，重派无意义，不扣 attempt）
 *   - 真失败 → `recordFailure`（指纹去重，attempt 递进）
 */
export function applyVerifyOutcome(
  plan: ProjectPlan,
  taskId: string,
  result: Pick<VerifyRunResult, "ok" | "fingerprint" | "rejected">,
): FailureOutcome {
  if (result.ok) {
    return { plan: markVerified(plan, taskId), blocked: false, reason: null, retryMode: null };
  }

  if (result.rejected) {
    const reason = `判据不可自动执行（${result.rejected.code}）：${result.rejected.reason}`;
    return {
      plan: {
        ...plan,
        nodes: plan.nodes.map((item) =>
          item.taskId === taskId ? { ...item, status: "blocked", blockedReason: reason } : item,
        ),
      },
      blocked: true,
      reason,
      retryMode: null,
    };
  }

  return recordFailure(plan, taskId, result.fingerprint || "empty-fingerprint");
}
