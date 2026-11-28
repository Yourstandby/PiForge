/**
 * 授权账本：把「这次会话被允许做什么」汇总成一份可展示、可对比的清单。
 *
 * 为什么需要：权限散在一个个弹窗里（挂载目录、放行主机、转发凭据、桌面动作），
 * 用户事后回答不了「这个会话到底拿到了什么」。这里把来源归一，UI/导出/`grants-report` 都用它。
 *
 * 纯函数、不读全局状态：输入是一次会话的授权来源，输出是去重排序后的账本。
 */

export interface GrantSource {
  /** 网络是否打开（默认关）。 */
  network?: boolean;
  /** 允许访问的宿主目录（read/write 都算一项，具体模式由 approvals 决定）。 */
  allowedRoots?: string[];
  /** 挂载进会话的路径（`-v host:guest`）。 */
  mounts?: string[];
  allowHosts?: string[];
  allowHostPatterns?: string[];
  allowCidrs?: string[];
  /** 凭据占位符名（真值不进账本）。 */
  credentials?: string[];
  /** 桌面自动化动作（click/type/screenshot…）。 */
  desktopActions?: string[];
  /** 是否放开了私有网段。 */
  allowPrivate?: boolean;
}

export interface Grants {
  network: boolean;
  paths: string[];
  hosts: string[];
  cidrs: string[];
  credentials: string[];
  desktop: string[];
  allowPrivate: boolean;
}

function uniqueSorted(values: Array<string | undefined>): string[] {
  const set = new Set<string>();
  for (const value of values) {
    const trimmed = (value ?? "").trim();
    if (trimmed) set.add(trimmed);
  }
  return [...set].sort();
}

export function collectGrants(sources: GrantSource[]): Grants {
  return {
    network: sources.some((source) => source.network === true),
    paths: uniqueSorted(sources.flatMap((source) => [...(source.allowedRoots ?? []), ...(source.mounts ?? [])])),
    hosts: uniqueSorted(
      sources.flatMap((source) => [...(source.allowHosts ?? []), ...(source.allowHostPatterns ?? [])]),
    ),
    cidrs: uniqueSorted(sources.flatMap((source) => source.allowCidrs ?? [])),
    credentials: uniqueSorted(sources.flatMap((source) => source.credentials ?? [])),
    desktop: uniqueSorted(sources.flatMap((source) => source.desktopActions ?? [])),
    allowPrivate: sources.some((source) => source.allowPrivate === true),
  };
}

/** 人类可读的账本：每一项都能回答「它为什么在这里」。 */
export function summarizeGrants(grants: Grants): string[] {
  const lines: string[] = [];
  lines.push(`network: ${grants.network ? "on" : "off"}${grants.allowPrivate ? " (private ranges allowed)" : ""}`);
  if (grants.paths.length > 0) lines.push(`paths: ${grants.paths.join(", ")}`);
  if (grants.hosts.length > 0) lines.push(`hosts: ${grants.hosts.join(", ")}`);
  if (grants.cidrs.length > 0) lines.push(`cidrs: ${grants.cidrs.join(", ")}`);
  if (grants.credentials.length > 0) lines.push(`credentials: ${grants.credentials.join(", ")} (placeholder only)`);
  if (grants.desktop.length > 0) lines.push(`desktop: ${grants.desktop.join(", ")}`);
  if (lines.length === 1 && !grants.network) lines.push("nothing granted beyond the workspace default");
  return lines;
}

/** 两次账本的差异：用于「本次又多了什么权限」这类提示。 */
export function diffGrants(before: Grants, after: Grants): { added: string[]; removed: string[] } {
  const flatten = (grants: Grants): string[] => [
    ...(grants.network ? ["network"] : []),
    ...(grants.allowPrivate ? ["allowPrivate"] : []),
    ...grants.paths.map((path) => `path:${path}`),
    ...grants.hosts.map((host) => `host:${host}`),
    ...grants.cidrs.map((cidr) => `cidr:${cidr}`),
    ...grants.credentials.map((name) => `credential:${name}`),
    ...grants.desktop.map((action) => `desktop:${action}`),
  ];
  const beforeSet = new Set(flatten(before));
  const afterSet = new Set(flatten(after));
  return {
    added: [...afterSet].filter((item) => !beforeSet.has(item)).sort(),
    removed: [...beforeSet].filter((item) => !afterSet.has(item)).sort(),
  };
}

/** 导出到 manifest.grants 的形状（扁平、只在有值时出现）。 */
export function grantsToManifest(grants: Grants): Record<string, string[] | boolean> {
  const out: Record<string, string[] | boolean> = { network: grants.network };
  if (grants.allowPrivate) out.allowPrivate = true;
  for (const [key, value] of Object.entries({
    paths: grants.paths,
    hosts: grants.hosts,
    cidrs: grants.cidrs,
    credentials: grants.credentials,
    desktop: grants.desktop,
  })) {
    if (Array.isArray(value) && value.length > 0) out[key] = value;
  }
  return out;
}
