/**
 * 构建产物目录的单一来源。
 *
 * 背景：`next.config.ts` 的 `distDir`、`next-build.mjs` 的 `out/`、
 * `bundle-agent-host.mjs` 的 `agent-host/dist` 原本各写一份字面量，结果是
 * **多个会话/worker 在同一个 checkout 里构建会互相清目录**（静态导出会清理
 * `.next-*`，打包顺序写错就得到"壳能开、引擎起不来"）。
 *
 * 约定：`PIFORGE_BUILD_TAG` 为空时所有路径与改动前完全一致（打包链路零影响）；
 * 设了 tag 就各自独立（`out-a/`、`.next-static-a/`、`agent-host/dist-a/`）。
 */
import path from "node:path";

/** tag 只允许 [A-Za-z0-9_-]，最长 32，避免路径穿越和超长目录名。 */
export function buildTag(env = process.env) {
  const raw = String(env.PIFORGE_BUILD_TAG ?? "").trim();
  return raw.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32);
}

export function buildDirs(repoRoot, env = process.env) {
  const tag = buildTag(env);
  const suffix = tag ? `-${tag}` : "";
  return {
    tag,
    suffix,
    nextStatic: path.join(repoRoot, `.next-static${suffix}`),
    nextStandalone: path.join(repoRoot, `.next${suffix}`),
    out: path.join(repoRoot, `out${suffix}`),
    agentHostDist: path.join(repoRoot, "agent-host", `dist${suffix}`),
    agentHostBundle: path.join(repoRoot, "agent-host", `bundle${suffix}`),
  };
}
