import { normalizeProjectPath } from "./project-color.ts";

/**
 * 项目根：cwd 里第一个「工具私有目录」（以 `.` 开头的路径段）之后的一切都属于
 * 程序自己的存储，不该在侧栏各占一行。
 *
 * 起因：open_design 每建一个设计工程就在 `<repo>/.od-projects/<uuid>` 下开会话，
 * 侧栏于是把每个 UUID 都当成一个项目；用户「从侧栏移除」后，下一个工程换了新
 * UUID，又冒出一行——看起来像移除失效，实际是另一个 key。
 *
 * 边界刻意选窄：只用点目录当信号（`.od-projects` / `.pi` / `.git` / `.cache`），
 * 不做「归到最近的已知项目」那种推断 —— 那会把 `D:/Foo/packages/app` 并进
 * `D:/Foo`，用户就没法把两个工程分开看了。点目录段恰好是最后一段时不截断，
 * 用户真的直接在某 `.xxx` 目录里工作时保留它自己的身份。
 *
 * 侧栏分组与「删除项目」的服务端全量匹配共用这一份实现，两边对"一个项目包含
 * 哪些 cwd"的判断必须完全一致。
 */
export function projectRootOf(cwd: string): string {
  const raw = (cwd ?? "").trim();
  if (!raw) return raw;
  const normalized = raw.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!normalized) return raw;
  const segments = normalized.split("/");
  const cut = segments.findIndex((segment, index) => index > 0 && index < segments.length - 1 && /^\.[^.]/.test(segment));
  if (cut <= 0) return raw;
  return segments.slice(0, cut).join("/") || raw;
}

/** 两个 cwd 是否属于同一个项目（Windows 大小写 / 斜杠 / 尾斜杠都算同一个）。 */
export function sameProjectRoot(a: string, b: string): boolean {
  const left = normalizeProjectPath(projectRootOf(a));
  const right = normalizeProjectPath(projectRootOf(b));
  return !!left && left === right;
}
