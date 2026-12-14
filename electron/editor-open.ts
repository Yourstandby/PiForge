/**
 * 探测并打开外部编辑器（VS Code / Insiders / Cursor）。
 *
 * 两条硬规则：
 *   1. 探测在打开**之前**做 —— 没装编辑器的机器上仓库卡根本不渲染这一行，不靠点击后报错。
 *   2. 打开失败吞掉：Windows 上 `code` 是 .cmd 包装，走 shell 才起得来；spawn 的异步
 *      error 单独接住，不让它冒到主进程。
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join, sep } from "node:path";

export interface DetectedEditor {
  id: string;
  label: string;
  /** 实际可执行文件（探测结果，不是命令名）。 */
  command: string;
}

interface EditorSpec {
  id: string;
  label: string;
  command: string;
  paths: Partial<Record<NodeJS.Platform, string[]>>;
}

const EDITOR_SPECS: EditorSpec[] = [
  {
    id: "vscode",
    label: "VS Code",
    command: "code",
    paths: {
      win32: [
        "%LOCALAPPDATA%/Programs/Microsoft VS Code/Code.exe",
        "%PROGRAMFILES%/Microsoft VS Code/Code.exe",
      ],
      darwin: ["/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"],
      linux: ["/usr/bin/code", "/snap/bin/code"],
    },
  },
  {
    id: "vscode-insiders",
    label: "VS Code Insiders",
    command: "code-insiders",
    paths: {
      win32: ["%LOCALAPPDATA%/Programs/Microsoft VS Code Insiders/Code - Insiders.exe"],
      darwin: ["/Applications/Visual Studio Code - Insiders.app/Contents/Resources/app/bin/code"],
      linux: ["/usr/bin/code-insiders", "/snap/bin/code-insiders"],
    },
  },
  {
    id: "cursor",
    label: "Cursor",
    command: "cursor",
    paths: {
      win32: ["%LOCALAPPDATA%/Programs/cursor/Cursor.exe"],
      darwin: ["/Applications/Cursor.app/Contents/Resources/app/bin/cursor"],
      linux: ["/usr/bin/cursor", "/opt/Cursor/cursor"],
    },
  },
];

export interface DetectOptions {
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  exists?: (path: string) => boolean;
}

function expandPath(value: string, env: Record<string, string | undefined>, platform: NodeJS.Platform) {
  const replaced = value.replace(/%([A-Z_]+)%/g, (_match, name: string) => env[name] ?? "\u0000");
  return platform === "win32" ? replaced.replaceAll("/", sep) : replaced;
}

function findInPath(
  command: string,
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform,
  exists: (path: string) => boolean
): string | null {
  const pathVar = env.PATH ?? env.Path ?? env.path ?? "";
  const extensions = platform === "win32" ? [".cmd", ".exe", ".bat", ""] : [""];
  for (const dir of pathVar.split(platform === "win32" ? ";" : ":")) {
    if (!dir) continue;
    for (const extension of extensions) {
      const candidate = join(dir, command + extension);
      if (exists(candidate)) return candidate;
    }
  }
  return null;
}

export function detectEditors(options: DetectOptions = {}): DetectedEditor[] {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const exists = options.exists ?? existsSync;
  const found: DetectedEditor[] = [];
  for (const spec of EDITOR_SPECS) {
    const installed = (spec.paths[platform] ?? [])
      .map((entry) => expandPath(entry, env, platform))
      .find((candidate) => exists(candidate));
    const command = installed ?? findInPath(spec.command, env, platform, exists);
    if (command) found.push({ id: spec.id, label: spec.label, command });
  }
  return found;
}

export interface OpenResult {
  ok: boolean;
  error?: string;
}

export function openInEditor(
  editorId: unknown,
  target: unknown,
  options: DetectOptions = {}
): OpenResult {
  if (typeof editorId !== "string" || typeof target !== "string" || !target.trim()) {
    return { ok: false, error: "invalid request" };
  }
  const platform = options.platform ?? process.platform;
  const exists = options.exists ?? existsSync;
  if (!exists(target)) return { ok: false, error: "path" };
  const editor = detectEditors(options).find((entry) => entry.id === editorId);
  if (!editor) return { ok: false, error: "editor" };
  try {
    // Windows 的 code 是 .cmd 包装，直接 spawn 会 ENOENT；带引号走 shell 才吃得下空格路径。
    const child =
      platform === "win32"
        ? spawn(`"${editor.command}" "${target}"`, {
            shell: true,
            detached: true,
            stdio: "ignore",
          })
        : spawn(editor.command, [target], { detached: true, stdio: "ignore" });
    // spawn 的失败是异步事件：不接住会变成 unhandled error 崩主进程。
    child.on("error", () => {});
    child.unref();
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
