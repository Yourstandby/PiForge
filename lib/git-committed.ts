import { execFile } from "node:child_process";
import { promisify } from "node:util";

/**
 * 「已提交」视角：这条分支相对基线（默认分支的 merge-base）**已经提交**的改动。
 *
 * Git 面板默认看的是工作区（未提交）；仓库卡说的是"相对基线"（含已提交）。
 * 两边口径不同，看同一个仓库会得到 0 与 32 这种看起来矛盾的数字 —— 所以这里给出
 * 第三种、也是用户最常问的那种视角：我这条分支到底改了哪些文件。
 *
 * 只用本地 refs，不 fetch、不推送。
 */
const run = promisify(execFile);

export interface CommittedFile {
  path: string;
  /** 单字母状态：A / M / D / R —— 和 Git 面板的徽标同一套。 */
  status: string;
  insertions: number;
  deletions: number;
}

export interface CommittedChanges {
  base: string | null;
  files: CommittedFile[];
}

async function git(cwd: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await run("git", ["-C", cwd, ...args], { windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
    return stdout;
  } catch {
    return null;
  }
}

/** `--name-status` 的一行：`M\tpath`，重命名是 `R100\told\tnew`（取新路径）。 */
export function parseNameStatus(stdout: string): Array<{ path: string; status: string }> {
  const rows: Array<{ path: string; status: string }> = [];
  for (const line of stdout.split("\n")) {
    if (line.trim().length === 0) continue;
    const [code, ...paths] = line.split("\t");
    if (!code || paths.length === 0) continue;
    rows.push({ path: paths[paths.length - 1] ?? "", status: code.slice(0, 1).toUpperCase() });
  }
  return rows;
}

/** `--numstat` 的输出 → 路径到增删行数。二进制是 `-\t-\tpath`。 */
export function parseNumstatMap(stdout: string): Map<string, { insertions: number; deletions: number }> {
  const map = new Map<string, { insertions: number; deletions: number }>();
  for (const line of stdout.split("\n")) {
    if (line.trim().length === 0) continue;
    const [added, removed, ...rest] = line.split("\t");
    const path = rest.join("\t");
    if (!path) continue;
    const insertions = added && added !== "-" ? Number(added) : 0;
    const deletions = removed && removed !== "-" ? Number(removed) : 0;
    map.set(path, {
      insertions: Number.isFinite(insertions) ? insertions : 0,
      deletions: Number.isFinite(deletions) ? deletions : 0,
    });
  }
  return map;
}

export function joinCommitted(
  names: Array<{ path: string; status: string }>,
  stats: Map<string, { insertions: number; deletions: number }>,
): CommittedFile[] {
  return names.map((row) => {
    const stat = stats.get(row.path);
    return {
      path: row.path,
      status: row.status,
      insertions: stat?.insertions ?? 0,
      deletions: stat?.deletions ?? 0,
    };
  });
}

/** 基线：远端默认分支优先（origin/HEAD），其次 origin/main、main、master；都没有就 null。 */
export async function resolveCommittedBase(cwd: string): Promise<string | null> {
  const candidates: string[] = [];
  const head = (await git(cwd, ["rev-parse", "--abbrev-ref", "origin/HEAD"]))?.trim();
  if (head && head !== "origin/HEAD") candidates.push(head);
  candidates.push("origin/main", "origin/master", "main", "master");
  for (const candidate of candidates) {
    const exists = await git(cwd, ["rev-parse", "--verify", "--quiet", `${candidate}^{commit}`]);
    if (exists === null) continue;
    const mergeBase = (await git(cwd, ["merge-base", candidate, "HEAD"]))?.trim();
    if (mergeBase) return mergeBase;
  }
  return null;
}

export async function readCommittedChanges(cwd: string): Promise<CommittedChanges> {
  const base = await resolveCommittedBase(cwd);
  if (!base) return { base: null, files: [] };
  const names = await git(cwd, ["diff", "--name-status", `${base}..HEAD`]);
  const stats = await git(cwd, ["diff", "--numstat", `${base}..HEAD`]);
  if (names === null) return { base, files: [] };
  return { base, files: joinCommitted(parseNameStatus(names), parseNumstatMap(stats ?? "")) };
}

/** 单个文件在「已提交」视角下的 diff（base..HEAD），给 Git 面板复用同一套渲染。 */
export async function readCommittedDiff(cwd: string, path: string): Promise<string> {
  const base = await resolveCommittedBase(cwd);
  if (!base) return "";
  const diff = await git(cwd, ["diff", `${base}..HEAD`, "--", path]);
  return diff ?? "";
}
