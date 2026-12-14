import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { parseGitHubRemote } from "./github/pulls.ts";

/**
 * 仓库同步概览：当前分支、和上游的差距、相对上游的增删行数。
 *
 * 面板上那张"仓库卡"要的就是这几个数字（t3 的 Git 面板同款信息），
 * 只读：不 fetch、不 push，读到的是本地已存在的 refs。
 */
const run = promisify(execFile);

export interface DiffGroup {
  insertions: number;
  deletions: number;
}

/** 「更改」的分类汇总（t3 那个弹层里的 代码 / 测试 / 生成文件 / 总计）。 */
export interface DiffGroups {
  code: DiffGroup;
  test: DiffGroup;
  generated: DiffGroup;
  total: DiffGroup;
}

/** 生成物：锁文件、构建产物、压缩产物 —— 这些行数不该和手写代码混在一起看。 */
const GENERATED = /(^|\/)(dist|build|out|release|\.next|coverage|node_modules)\//u;
const LOCKFILE = /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lock|Cargo\.lock)$/u;
const MINIFIED = /\.(min\.(js|css)|map|generated\.[a-z]+)$/u;
const TEST = /(^|\/)(__tests__|tests?|specs?)\//u;
const TEST_FILE = /\.(test|spec)\.[a-z]+$/u;

export function classifyPath(path: string): "code" | "test" | "generated" {
  const normalized = path.replace(/\\/gu, "/");
  if (GENERATED.test(normalized) || LOCKFILE.test(normalized) || MINIFIED.test(normalized)) return "generated";
  if (TEST.test(normalized) || TEST_FILE.test(normalized)) return "test";
  return "code";
}

/** 按分类累加 numstat；总计单独算一遍，避免"分类漏了一种"时总数对不上。 */
export function sumNumstatByKind(stdout: string): DiffGroups {
  const groups: DiffGroups = {
    code: { insertions: 0, deletions: 0 },
    test: { insertions: 0, deletions: 0 },
    generated: { insertions: 0, deletions: 0 },
    total: { insertions: 0, deletions: 0 },
  };
  for (const line of stdout.split("\n")) {
    if (line.trim().length === 0) continue;
    const [added, removed, ...rest] = line.split("\t");
    const path = rest.join("\t");
    const a = added && added !== "-" ? Number(added) : 0;
    const r = removed && removed !== "-" ? Number(removed) : 0;
    const insertions = Number.isFinite(a) ? a : 0;
    const deletions = Number.isFinite(r) ? r : 0;
    const kind = classifyPath(path);
    groups[kind].insertions += insertions;
    groups[kind].deletions += deletions;
    groups.total.insertions += insertions;
    groups.total.deletions += deletions;
  }
  return groups;
}

export interface GitSyncSnapshot {
  /** `origin` 的网页地址（识别不出 GitHub 就是 null）。 */
  origin: string | null;
  branch: string | null;
  /** 上游 ref（`origin/main`）；没有上游就是 null。 */
  upstream: string | null;
  ahead: number;
  behind: number;
  /** 「更改」的对比基线（默认分支优先，和 t3 的 "对比 origin/…" 一个意思）。 */
  compareBase: string | null;
  /** 分类汇总：代码 / 测试 / 生成文件 / 总计。 */
  groups: DiffGroups;
  /** 工作区里还没提交的文件数（`git status --porcelain` 的行数）。 */
  uncommittedFiles: number;
  /** 相对**基线**（上游与本地的 merge-base，含未提交改动）的增删行数。 */
  insertions: number;
  deletions: number;
  files: number;
}

/** `--numstat` 的输出：`12\t3\tpath`；二进制是 `-\t-\tpath`。 */
export function sumNumstat(stdout: string): { insertions: number; deletions: number; files: number } {
  let insertions = 0;
  let deletions = 0;
  let files = 0;
  for (const line of stdout.split("\n")) {
    if (line.trim().length === 0) continue;
    const [added, removed] = line.split("\t");
    // 二进制文件给的是 "-"，不计行数但算一个文件。
    if (added && removed && added !== "-" && removed !== "-") {
      const a = Number(added);
      const r = Number(removed);
      if (Number.isFinite(a)) insertions += a;
      if (Number.isFinite(r)) deletions += r;
    }
    files += 1;
  }
  return { insertions, deletions, files };
}

async function git(cwd: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await run("git", ["-C", cwd, ...args], { windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
    return stdout.trim();
  } catch {
    return null;
  }
}

/** remote（ssh / https 都算）→ 可以直接点的网页地址。 */
export function remoteWebUrl(remote: string | null): string | null {
  if (!remote) return null;
  const ref = parseGitHubRemote(remote);
  return ref ? `https://github.com/${ref.fullName}` : null;
}

export async function readGitSync(cwd: string): Promise<GitSyncSnapshot> {
  const origin = remoteWebUrl(await git(cwd, ["remote", "get-url", "origin"]));
  // 和上面的 groups 是两个口径：groups 是"相对基线（含已提交）"，这个是"还没提交"。
  const status = await git(cwd, ["status", "--porcelain"]);
  const uncommittedFiles = status ? status.split("\n").filter((line) => line.trim().length > 0).length : 0;
  const branch = (await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])) || null;
  const upstream = (await git(cwd, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"])) || null;
  let ahead = 0;
  let behind = 0;
  let compareBase: string | null = null;
  let groups: DiffGroups = {
    code: { insertions: 0, deletions: 0 },
    test: { insertions: 0, deletions: 0 },
    generated: { insertions: 0, deletions: 0 },
    total: { insertions: 0, deletions: 0 },
  };
  let insertions = 0;
  let deletions = 0;
  let files = 0;
  if (upstream) {
    // --left-right --count：左边是上游独有的（behind），右边是本地独有（ahead）。只算已提交。
    const counts = await git(cwd, ["rev-list", "--left-right", "--count", `${upstream}...HEAD`]);
    if (counts) {
      const [left, right] = counts.split(/\s+/u);
      behind = Number(left) || 0;
      ahead = Number(right) || 0;
    }
    /**
     * 「更改」的口径（和 t3 一致）：拿**分叉点**（merge-base）当基线做两点 diff，
     * 所以工作区里还没提交的改动也算进去 —— 改文件时数字当场就动。
     * 用 `upstream...HEAD` 三点只算已提交，边写代码边看会是"没变化"。
     */
    /**
     * 基线挑法（和 t3 一致：默认拿远端默认分支当基线 —— 工作分支相对 main 的差距，
     * 才是"这次一共改了多少"）：origin/HEAD → 上游分支。
     */
    const defaultBranch = (await git(cwd, ["rev-parse", "--abbrev-ref", "origin/HEAD"])) || null;
    compareBase = defaultBranch && defaultBranch !== "origin/HEAD" ? defaultBranch : upstream;
    const base = await git(cwd, ["merge-base", compareBase, "HEAD"]);
    const numstat = await git(cwd, ["diff", "--numstat", base ? base : `${compareBase}...HEAD`]);
    if (numstat) {
      ({ insertions, deletions, files } = sumNumstat(numstat));
      groups = sumNumstatByKind(numstat);
    }
  }
  return { origin, branch, upstream, ahead, behind, compareBase, groups, uncommittedFiles, insertions, deletions, files };
}
