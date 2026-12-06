/**
 * 产物闸门 —— 和命令闸门并列的第二类判据。
 *
 * 补的是一个具体漏判：worker 说"做完了"、verify 也绿了，但它只改了测试文件，
 * 契约要求的交付物根本没生成。退出码看不见"文件不存在"，这个闸门看得见。
 *
 * 指纹必须带 `artifact:` 前缀：产物缺失和命令红是两类事故，混成一个指纹会让
 * 「相同失败连续两次」的刹车误判 —— agent 明明在两种错之间来回，却被当成一直犯同一个错。
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, normalize } from "node:path";

export interface ArtifactSpec {
  /** 相对仓库根的路径。绝对路径 / .. 一律拒绝。 */
  path: string;
  /** 小于这个字节数视为没生成完（写一半的产物比没有更危险）。 */
  minBytes?: number;
  /** 内容里必须出现的片段（按原文匹配，不解释正则）。 */
  mustContain?: string[];
}

export interface ArtifactCheck {
  ok: boolean;
  problems: string[];
  /** 稳定的机器指纹：只有问题种类和路径参与，不含行号/时间。 */
  fingerprint: string;
}

/** 读太多等于把整个产物读进内存：只扫开头这段。 */
const MAX_SCAN_BYTES = 512 * 1024;

function strArray(value: unknown): string[] {
  if (typeof value === "string") return value.trim() ? [value.trim()] : [];
  if (!Array.isArray(value)) return [];
  return value.map((item) => String(item).trim()).filter(Boolean);
}

function safeRelativePath(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (isAbsolute(trimmed) || /^[A-Za-z]:[\\/]/.test(trimmed)) return null;
  const normalized = normalize(trimmed).replace(/\\/g, "/");
  if (normalized.startsWith("..") || normalized.includes("/../")) return null;
  return normalized;
}

export function parseArtifactSpecs(
  raw: unknown,
): { ok: true; specs: ArtifactSpec[] } | { ok: false; reason: string } {
  if (raw === undefined || raw === null) return { ok: true, specs: [] };
  if (!Array.isArray(raw)) return { ok: false, reason: "artifacts 必须是数组" };
  const specs: ArtifactSpec[] = [];
  for (const entry of raw) {
    if (typeof entry === "string") {
      const path = safeRelativePath(entry);
      if (!path) return { ok: false, reason: "产物路径不合法：" + String(entry) };
      specs.push({ path });
      continue;
    }
    if (typeof entry !== "object" || entry === null) {
      return { ok: false, reason: "artifacts 的每一项必须是字符串或对象" };
    }
    const item = entry as { path?: unknown; minBytes?: unknown; mustContain?: unknown };
    const path = safeRelativePath(String(item.path ?? ""));
    if (!path) return { ok: false, reason: "产物路径不合法：" + String(item.path ?? "") };
    const minBytes = typeof item.minBytes === "number" && Number.isFinite(item.minBytes)
      ? Math.max(0, Math.trunc(item.minBytes))
      : undefined;
    const mustContain = strArray(item.mustContain);
    specs.push({ path, ...(minBytes === undefined ? {} : { minBytes }), ...(mustContain.length === 0 ? {} : { mustContain }) });
  }
  return { ok: true, specs };
}

/**
 * 从契约里读产物声明。顶层 artifacts 对所有切片生效，切片自己的再并进来。
 * 契约不可读时返回空集 —— 闸门是加分项，不能因为它把没写 artifacts 的老契约全判红。
 */
export function loadArtifactSpecs(
  cwd: string,
  taskId: string,
): { ok: true; specs: ArtifactSpec[] } | { ok: false; reason: string } {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(taskId)) return { ok: true, specs: [] };
  const file = join(cwd, ".pi", "tasks", taskId, "contract.json");
  if (!existsSync(file)) return { ok: true, specs: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    return { ok: false, reason: "契约不是合法 JSON：" + (error instanceof Error ? error.message : String(error)) };
  }
  const raw = (parsed ?? {}) as { artifacts?: unknown; slices?: unknown };
  const collected: ArtifactSpec[] = [];
  const top = parseArtifactSpecs(raw.artifacts);
  if (!top.ok) return top;
  collected.push(...top.specs);
  if (Array.isArray(raw.slices)) {
    for (const slice of raw.slices) {
      const sliceArtifacts = (slice as { artifacts?: unknown } | null)?.artifacts;
      if (sliceArtifacts === undefined) continue;
      const parsedSlice = parseArtifactSpecs(sliceArtifacts);
      if (!parsedSlice.ok) return parsedSlice;
      collected.push(...parsedSlice.specs);
    }
  }
  const seen = new Set<string>();
  const specs = collected.filter((spec) => {
    if (seen.has(spec.path)) return false;
    seen.add(spec.path);
    return true;
  });
  return { ok: true, specs };
}

export const OK_ARTIFACT_CHECK: ArtifactCheck = { ok: true, problems: [], fingerprint: "artifact:ok" };

/** 按声明逐个查产物。workdir 是仓库根，路径一律相对它。 */
export function checkArtifacts(workdir: string, specs: readonly ArtifactSpec[]): ArtifactCheck {
  if (specs.length === 0) return OK_ARTIFACT_CHECK;
  const problems: string[] = [];
  for (const spec of specs) {
    const file = join(workdir, spec.path);
    if (!existsSync(file)) {
      problems.push("缺失 " + spec.path);
      continue;
    }
    let size = 0;
    try {
      const stat = statSync(file);
      if (stat.isDirectory()) {
        problems.push("是目录 " + spec.path);
        continue;
      }
      size = stat.size;
    } catch {
      problems.push("读不到 " + spec.path);
      continue;
    }
    if (spec.minBytes !== undefined && size < spec.minBytes) {
      problems.push("太小 " + spec.path + "（" + size + " < " + spec.minBytes + " 字节）");
      continue;
    }
    const needles = spec.mustContain ?? [];
    if (needles.length === 0) continue;
    let content = "";
    try {
      content = readFileSync(file, "utf8").slice(0, MAX_SCAN_BYTES);
    } catch {
      problems.push("读不到 " + spec.path);
      continue;
    }
    for (const needle of needles) {
      if (!content.includes(needle)) problems.push("内容缺 " + JSON.stringify(needle) + " 于 " + spec.path);
    }
  }
  if (problems.length === 0) return OK_ARTIFACT_CHECK;
  const kinds = problems.map((problem) => problem.split(" ")[0] + " " + (problem.split(" ")[1] ?? "")).sort();
  return {
    ok: false,
    problems,
    // 指纹只留"问题种类 + 路径"：大小差几个字节不算另一种错，否则永远判不出相同失败。
    fingerprint: "artifact:" + kinds.join("|").slice(0, 400),
  };
}
