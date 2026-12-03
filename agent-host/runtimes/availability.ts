/**
 * 找 rpi 二进制、探它的版本。
 *
 * 优先级：显式环境变量 > 打包后的 resources 目录 > PATH。找不到不算错误 ——
 * 装不装 rpi 是用户的自由，设置页只需要把选项置灰。
 *
 * 所有探测都是**有上限**的：`--version` 卡住的二进制不能把设置页一起挂住。
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { AgentRuntimeStatus } from "../../lib/agent-runtimes.ts";
import { RPI_PI_BASELINE } from "./rpi-protocol.ts";

/** 用户显式指定的路径优先级最高（开发时指向 cargo target 里的二进制）。 */
const ENV_KEYS = ["PI_RPI_BINARY", "RPI_BINARY_PATH"] as const;

/** 打包后随包附带的目录（electron-builder extraResources）。 */
const RESOURCE_SUBDIRS = ["rpi", join("bin", "rpi")];

const VERSION_TIMEOUT_MS = 5_000;

export interface RpiResolveOptions {
  /** 只读 env 快照：不用 NodeJS.ProcessEnv，测试才敢传一个纯对象。 */
  env?: Record<string, string | undefined>;
  resourcesPath?: string | null;
  platform?: NodeJS.Platform;
  exists?: (path: string) => boolean;
}

function binaryNames(platform: NodeJS.Platform): string[] {
  return platform === "win32" ? ["rpi.exe", "rpi"] : ["rpi"];
}

/** 在 PATH 里按顺序找；纯函数，测试不用碰真实文件系统。 */
export function findOnPath(
  command: string,
  pathValue: string | undefined,
  platform: NodeJS.Platform = process.platform,
  exists: (path: string) => boolean = existsSync,
): string | null {
  if (!pathValue) return null;
  const separator = platform === "win32" ? ";" : ":";
  for (const dir of pathValue.split(separator)) {
    const trimmed = dir.trim().replace(/^"|"$/g, "");
    if (!trimmed) continue;
    const candidate = join(trimmed, command);
    if (exists(candidate)) return candidate;
  }
  return null;
}

/** 按优先级列出候选路径（只列存在的）。 */
export function resolveRpiBinaryCandidates(options: RpiResolveOptions = {}): string[] {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const exists = options.exists ?? existsSync;
  const found: string[] = [];
  const push = (candidate: string | null | undefined): void => {
    if (!candidate) return;
    if (found.includes(candidate)) return;
    if (!exists(candidate)) return;
    found.push(candidate);
  };

  for (const key of ENV_KEYS) push(env[key]?.trim());
  if (options.resourcesPath) {
    for (const subdir of RESOURCE_SUBDIRS) {
      for (const name of binaryNames(platform)) {
        push(join(options.resourcesPath, subdir, name));
      }
    }
  }
  for (const name of binaryNames(platform)) {
    push(findOnPath(name, env.PATH ?? env.Path, platform, exists));
  }
  return found;
}

export function resolveRpiBinary(options: RpiResolveOptions = {}): string | null {
  return resolveRpiBinaryCandidates(options)[0] ?? null;
}

/**
 * 找 rust-bridge 边件。和 rpi 本体一样按 环境变量 > resources > PATH 找，
 * 只是名字不同 —— 打包后它随 extraResources 落在 resources/runtime-bridge/。
 */
export function resolveBridgeBinaryCandidates(options: RpiResolveOptions = {}): string[] {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const exists = options.exists ?? existsSync;
  const names = platform === "win32" ? ["runtime-bridge.exe", "runtime-bridge"] : ["runtime-bridge"];
  const found: string[] = [];
  const push = (candidate: string | null | undefined): void => {
    if (!candidate || found.includes(candidate) || !exists(candidate)) return;
    found.push(candidate);
  };
  push(env.PI_RPI_BRIDGE?.trim());
  if (options.resourcesPath) {
    for (const name of names) push(join(options.resourcesPath, "runtime-bridge", name));
  }
  for (const name of names) push(findOnPath(name, env.PATH ?? env.Path, platform, exists));
  return found;
}

export function resolveRpiBridgeBinary(options: RpiResolveOptions = {}): string | null {
  return resolveBridgeBinaryCandidates(options)[0] ?? null;
}

/**
 * Host 进程里的默认查找：打包后靠 `PIFORGE_RESOURCES_PATH`（Electron 主进程注入），
 * 开发时靠 cargo 的 target/release 或 PATH。
 */
export function resolveRpiBridgeBinaryForHost(env: Record<string, string | undefined> = process.env): string | null {
  return resolveRpiBridgeBinary({
    env,
    resourcesPath: env.PIFORGE_RESOURCES_PATH?.trim() || null,
  });
}

/** 只用到 execFile 的一个子集：够窄，测试才能给个纯函数。 */
export type ExecFileLike = (
  file: string,
  args: readonly string[],
  options: { timeout: number; windowsHide: boolean },
  callback: (error: Error | null, stdout: string) => void,
) => void;

export interface ProbeRpiOptions extends RpiResolveOptions {
  /** 测试注入点；缺省走 node:child_process 的 execFile。 */
  execFileImpl?: ExecFileLike;
}

const defaultExecFile: ExecFileLike = (file, args, options, callback) => {
  execFile(file, [...args], options, (error, stdout) => {
    callback(error, String(stdout ?? ""));
  });
};

function readVersion(stdout: string): string | null {
  const line = stdout.split(/\r?\n/).find((entry) => entry.trim());
  if (!line) return null;
  // 上游可能输出 "rpi 0.36.0" 或裸版本号，两个都认。
  const match = /v?(\d+\.\d+\.\d+(?:[-+][\w.]+)?)/.exec(line);
  return match ? match[1] : line.trim();
}

/** 探测 rpi 是否可用；永不抛异常，失败就落在 `unavailableReason`。 */
export async function probeRpiRuntime(options: ProbeRpiOptions = {}): Promise<AgentRuntimeStatus> {
  const binaryPath = resolveRpiBinary(options);
  if (!binaryPath) {
    return {
      id: "rpi",
      available: false,
      version: null,
      binaryPath: null,
      unavailableReason: "未找到 rpi 可执行文件（设置 PI_RPI_BINARY 或安装 rpi）",
      piBaseline: RPI_PI_BASELINE,
    };
  }
  const run = options.execFileImpl ?? defaultExecFile;
  const version = await new Promise<string | null>((resolve) => {
    run(
      binaryPath,
      ["--version"],
      { timeout: VERSION_TIMEOUT_MS, windowsHide: true },
      (error, stdout) => {
        resolve(error ? null : readVersion(stdout));
      },
    );
  });
  if (!version) {
    return {
      id: "rpi",
      available: false,
      version: null,
      binaryPath,
      unavailableReason: "rpi --version 没有返回版本号",
      piBaseline: RPI_PI_BASELINE,
    };
  }
  return {
    id: "rpi",
    available: true,
    version,
    binaryPath,
    piBaseline: RPI_PI_BASELINE,
  };
}
