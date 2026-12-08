/**
 * 改动归属：把「工作区里变了什么」拆成「谁的」。
 *
 * 症状：同一项目里两个会话并行，模型拿 `git status` 当镜子，看到别人的改动，只能
 * 含糊地说"有不是我做的改动"。根源不是隔离不足，而是**没有归属判定层**——工作区
 * 的变化从来没有被分配到具体的会话 / 席位 / 工作树账上。
 *
 * 这个模块只放纯函数：输入是三份已经是路径清单的东西（工作区变化、本会话写入证据、
 * 其他账户认领），输出四档归属。IO（git status、会话 JSONL、快照 manifest）一律
 * 不进来，判定优先级才能用 fixture 直接测。
 *
 * 判定优先级（先命中先赢）：
 *   mine      本会话工具调用写过（有证据）
 *   other     其他账户认领
 *   previous  会话基线之前工作区就已脏（不是任何会话改的）
 *   unclaimed 基线之后才出现、但没人认领（可能是人手动改的、脚本产物、formatter）
 *
 * mine ∩ other 同时成立时仍归 mine，但 `contested` 置真：宁可显示成冲突，
 * 也不给一个自信的错误答案。
 */

export type AttributionBucket = "mine" | "other" | "previous" | "unclaimed";

export const ATTRIBUTION_BUCKETS: AttributionBucket[] = ["mine", "other", "previous", "unclaimed"];

/** 账户：一个会话、一个席位、或一棵工作树。 */
export interface AttributionAccount {
  name: string;
  kind: "session" | "seat" | "worktree";
  /** 它认领的仓库相对路径。 */
  claimed: string[];
}

export interface AttributionInput {
  /** 工作区当前已变化的相对路径（同 git status 的口径）。 */
  changed: string[];
  /** 本会话工具调用写过的路径（write / edit / multiedit）。 */
  written?: string[];
  /** 会话基线之前就存在且未提交的路径（快照的 pre-existing dirty）。 */
  previous?: string[];
  /** 其他账户。 */
  others?: AttributionAccount[];
  /** Windows 下同一条路径只差大小写。 */
  caseInsensitive?: boolean;
}

export interface AttributedPath {
  /** 原样保留调用方给的写法（"/" 分隔、仓库相对）。 */
  path: string;
  bucket: AttributionBucket;
  /** 本会话是否留下了写入证据。 */
  evidenced: boolean;
  /** 本会话与其他账户同时认领。 */
  contested: boolean;
  /** bucket=other（或 contested）时，认领它的账户名。 */
  owners: string[];
}

/** 统一成 "/" 分隔、去掉 "./" 前缀、去尾部斜杠；不做大小写变换。 */
export function normalizeRelative(input: string): string {
  let value = input.replace(/\\/g, "/").trim();
  while (value.startsWith("./")) value = value.slice(2);
  value = value.replace(/\/+$/g, "");
  return value;
}

/**
 * 绝对路径 → 仓库相对路径；落在仓库外（或就是仓库根）返回 null。
 *
 * 工具调用里的 `path` 可能是绝对的，可能是相对 cwd 的，也可能在子目录里，
 * 所以这一层必须由调用方显式做，不能靠字符串前缀糊过去。
 */
export function toRepoRelative(
  repoRoot: string,
  target: string,
  options: { caseInsensitive?: boolean } = {},
): string | null {
  const caseInsensitive = options.caseInsensitive ?? false;
  const root = normalizeRelative(repoRoot);
  const value = normalizeRelative(target);
  if (!root || !value) return null;
  const cmpRoot = caseInsensitive ? root.toLowerCase() : root;
  const cmpValue = caseInsensitive ? value.toLowerCase() : value;
  if (cmpValue === cmpRoot) return null;
  const prefix = cmpRoot.endsWith("/") ? cmpRoot : cmpRoot + "/";
  if (!cmpValue.startsWith(prefix)) return null;
  return value.slice(root.length + 1) || null;
}

function dedupe(paths: string[], caseInsensitive: boolean): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of paths) {
    const path = normalizeRelative(raw);
    if (!path) continue;
    const key = caseInsensitive ? path.toLowerCase() : path;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(path);
  }
  return out;
}

function keyOf(path: string, caseInsensitive: boolean): string {
  return caseInsensitive ? path.toLowerCase() : path;
}

export function attributeChanges(input: AttributionInput): AttributedPath[] {
  const caseInsensitive = input.caseInsensitive ?? false;

  const written = new Set(dedupe(input.written ?? [], caseInsensitive).map((p) => keyOf(p, caseInsensitive)));
  const previous = new Set(dedupe(input.previous ?? [], caseInsensitive).map((p) => keyOf(p, caseInsensitive)));

  const claims = new Map<string, string[]>();
  for (const account of input.others ?? []) {
    for (const path of dedupe(account.claimed, caseInsensitive)) {
      const key = keyOf(path, caseInsensitive);
      const owners = claims.get(key);
      if (!owners) claims.set(key, [account.name]);
      else if (!owners.includes(account.name)) owners.push(account.name);
    }
  }

  const changed = dedupe(input.changed, caseInsensitive);
  const out: AttributedPath[] = [];
  for (const path of changed) {
    const key = keyOf(path, caseInsensitive);
    const evidenced = written.has(key);
    const owners = claims.get(key) ?? [];
    const bucket: AttributionBucket = evidenced
      ? "mine"
      : owners.length > 0
        ? "other"
        : previous.has(key)
          ? "previous"
          : "unclaimed";
    out.push({
      path,
      bucket,
      evidenced,
      contested: evidenced && owners.length > 0,
      owners: [...owners].sort(),
    });
  }
  return out;
}

export interface AttributionSummary {
  counts: Record<AttributionBucket, number>;
  total: number;
  /** 其他账户按涉及文件数降序（同数按名字升序）。 */
  accounts: Array<{ name: string; files: number }>;
  /** 本会话与其他账户同时认领的路径。 */
  contested: string[];
}

export function summarizeAttribution(paths: AttributedPath[]): AttributionSummary {
  const counts: Record<AttributionBucket, number> = { mine: 0, other: 0, previous: 0, unclaimed: 0 };
  const perAccount = new Map<string, number>();
  const contested: string[] = [];
  for (const entry of paths) {
    counts[entry.bucket] += 1;
    if (entry.contested) contested.push(entry.path);
    for (const owner of entry.owners) perAccount.set(owner, (perAccount.get(owner) ?? 0) + 1);
  }
  const accounts = [...perAccount.entries()]
    .map(([name, files]) => ({ name, files }))
    .sort((a, b) => (b.files - a.files) || a.name.localeCompare(b.name));
  return { counts, total: paths.length, accounts, contested: contested.sort() };
}

/**
 * 给模型看的一段话。返回 null 表示"没什么可说的"——工作区干净，或者只有自己的改动，
 * 不该往 prefix 里塞噪声（每轮注入会打断 prefix cache，这份代码库为此吃过亏）。
 */
export function renderAttributionNote(
  summary: AttributionSummary,
  options: { maxAccounts?: number } = {},
): string | null {
  const maxAccounts = options.maxAccounts ?? 3;
  const noisy = summary.counts.other + summary.counts.previous + summary.counts.unclaimed;
  if (summary.total === 0 || noisy === 0) return null;

  const shown = summary.accounts.slice(0, maxAccounts).map((a) => `"${a.name}" (${a.files})`);
  const hidden = summary.accounts.length - shown.length;
  const parts = [
    `${summary.counts.mine} written by you`,
    summary.counts.other > 0 ? `${summary.counts.other} by other accounts: ${shown.join(", ")}${hidden > 0 ? ` and ${hidden} more` : ""}` : null,
    summary.counts.previous > 0 ? `${summary.counts.previous} already dirty before this session started` : null,
    summary.counts.unclaimed > 0 ? `${summary.counts.unclaimed} unclaimed` : null,
  ].filter((part): part is string => part !== null);

  const lines = [
    `Other sessions share this checkout. Of ${summary.total} changed files: ${parts.join("; ")}.`,
    "Treat only files you wrote as your work. Do not revert, reformat, or report other accounts' changes as mistakes.",
  ];
  if (summary.contested.length > 0) {
    lines.push(`Also touched by someone else (assume concurrent edits, never overwrite blindly): ${summary.contested.slice(0, 5).join(", ")}.`);
  }
  return lines.join("\n");
}
