/**
 * 中立 runner：verify 必须由一个没参与写代码的进程在干净树上跑。
 *
 * 破过的坑就在手边：artifact-gate 的注释里记着「verify 绿了，但产物根本没生成」——
 * 退出码只能证明「跑过的那台机器上没报错」，如果那台机器本身就是 writer 的工作区，
 * 它可能带着未提交改动、别人的脏文件、或者被 writer 临时改过的测试。
 *
 * 所以这里的规矩是：先 commit，再 `git worktree add --detach <sha>`，在这个只读
 * 现场上跑命令，跑完删掉。命令与 git 都走注入的 exec，Host 侧接真实子进程，
 * 测试里就不用真的建工作树。
 */
export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type RunnerExec = (command: string, args: string[], options: { cwd: string }) => Promise<ExecResult>;

export interface DiffStat {
  files: string[];
  insertions: number;
  deletions: number;
}

/** 二进制文件在 numstat 里是 `-`，不能当 0 算（那会让回灌看起来毫无改动）。 */
export function parseNumstat(stdout: string): DiffStat {
  const files: string[] = [];
  let insertions = 0;
  let deletions = 0;
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split("\t");
    if (parts.length < 3) continue;
    const added = parts[0]!;
    const removed = parts[1]!;
    const file = parts.slice(2).join("\t");
    files.push(file);
    insertions += added === "-" ? 0 : Number.parseInt(added, 10) || 0;
    deletions += removed === "-" ? 0 : Number.parseInt(removed, 10) || 0;
  }
  return { files, insertions, deletions };
}

export async function collectDiffStat(exec: RunnerExec, repo: string, sha: string): Promise<DiffStat> {
  const result = await exec("git", ["show", "--numstat", "--format=", sha], { cwd: repo });
  if (result.code !== 0) throw new Error("读不到 " + sha + " 的改动：" + result.stderr.trim());
  return parseNumstat(result.stdout);
}

export type NeutralFailure = "worktree-failed" | "verify-failed" | "cleanup-failed";

export interface NeutralVerifyInput {
  repo: string;
  sha: string;
  /** 验证命令与参数，例如 node scripts/verify.mjs --fast。 */
  command: string;
  args?: readonly string[];
  worktreePath: string;
  exec: RunnerExec;
  /** 判定 verify 失败的退出码阈值之外，还给一个时长上限（默认 15 分钟）。 */
  timeoutMs?: number;
  now?: () => number;
}

export interface NeutralVerifyResult {
  ok: boolean;
  exitCode: number;
  durationMs: number;
  command: string;
  /** 工作树有没有干净删掉；没删掉要把路径交给人，别悄悄留一堆 worktree。 */
  cleanup: "removed" | "failed";
  failure?: NeutralFailure;
  stderrTail?: string;
}

export async function runNeutralVerify(input: NeutralVerifyInput): Promise<NeutralVerifyResult> {
  const now = input.now ?? Date.now;
  const commandLine = [input.command, ...(input.args ?? [])].join(" ");
  const added = await input.exec("git", ["worktree", "add", "--detach", input.worktreePath, input.sha], {
    cwd: input.repo,
  });
  if (added.code !== 0) {
    return {
      ok: false,
      exitCode: -1,
      durationMs: 0,
      command: commandLine,
      cleanup: "removed",
      failure: "worktree-failed",
      stderrTail: added.stderr.trim().slice(-500),
    };
  }

  const startedAt = now();
  let verify: ExecResult;
  try {
    verify = await input.exec(input.command, [...(input.args ?? [])], { cwd: input.worktreePath });
  } catch (error) {
    /* 命令本身炸了也要拆工作树：留下一堆 worktree 比验证失败更难收拾。 */
    await input.exec("git", ["worktree", "remove", "--force", input.worktreePath], { cwd: input.repo });
    throw error;
  }
  const durationMs = now() - startedAt;

  const removed = await input.exec("git", ["worktree", "remove", "--force", input.worktreePath], {
    cwd: input.repo,
  });
  const cleanup = removed.code === 0 ? "removed" : "failed";

  return {
    ok: verify.code === 0 && cleanup === "removed",
    exitCode: verify.code,
    durationMs,
    command: commandLine,
    cleanup,
    ...(verify.code === 0 ? {} : { failure: "verify-failed" as const }),
    stderrTail: verify.stderr.trim().slice(-500),
  };
}
